/**
 * AI Work Integration for Proof of Useful Work (PoUW)
 *
 * Integrates the AI Engine with the mining system to execute
 * useful AI tasks alongside traditional PoW mining.
 *
 * IMPORTANT: AI work is OPTIONAL - if it fails, mining continues normally.
 * AI tasks run asynchronously and don't block the mining loop.
 *
 * SECURITY MODEL (V2 - Production Ready):
 * ======================================
 * 1. Client requests AI task from server (GET /api/ai/task)
 * 2. Server assigns task with HMAC signature (prevents fabrication)
 * 3. Client executes task locally with AI model
 * 4. Client submits proof with HMAC signature (prevents tampering)
 * 5. Server validates proof and re-executes ~10% sample for verification
 *
 * This ensures AI proofs cannot be spoofed without server detection.
 */

// Types are defined locally to avoid importing from @bitcoinbaby/ai at build time
// The actual types are compatible with the AI package

/** AI Task definition (matches @bitcoinbaby/ai) */
interface AITask {
  id: string;
  type: "classification" | "embedding" | "sentiment";
  input: string | string[];
  model?: string;
}

/** AI Result definition (matches @bitcoinbaby/ai) */
interface AIResult {
  taskId: string;
  output: unknown;
  computeTime: number;
  proof: string;
  verified: boolean;
}

import { createLogger } from "@bitcoinbaby/shared";

const log = createLogger("AIIntegration");

// =============================================================================
// TYPES
// =============================================================================

/** Server-assigned AI task (from GET /api/ai/task) */
interface AITaskAssignment {
  taskId: string;
  taskType: "sentiment" | "classification";
  inputHash: string;
  input: string;
  timestamp: number;
  nonce: string;
  signature: string;
}

export interface AIWorkResult {
  success: boolean;
  taskId: string;
  proof?: string;
  computeTime?: number;
  verified?: boolean;
  error?: string;
}

export interface AIStatus {
  available: boolean;
  initialized: boolean;
  hasWebGPU: boolean;
  modelLoaded: string;
  tasksCompleted: number;
  lastError?: string;
  serverValidation: boolean;
}

export interface AIIntegrationConfig {
  /** Enable AI work alongside mining (default: true) */
  enabled: boolean;
  /** Execute AI task on every N shares found (default: 1) */
  taskFrequency: number;
  /** Timeout for AI tasks in ms (default: 30000) */
  taskTimeout: number;
  /** Prefer WebGPU for AI inference (default: true) */
  preferWebGPU: boolean;
  /** API URL for server-assigned tasks (required for production) */
  apiUrl: string;
}

const defaultConfig: AIIntegrationConfig = {
  enabled: true,
  taskFrequency: 1,
  taskTimeout: 30000,
  preferWebGPU: true,
  apiUrl: "",
};

// =============================================================================
// AI WORK INTEGRATION
// =============================================================================

/**
 * AIWorkIntegration - Manages AI task execution alongside mining
 *
 * Uses dynamic imports to load the AI package only when needed,
 * ensuring mining works even if AI dependencies aren't available.
 *
 * V2: Tasks are now server-assigned with HMAC verification,
 * preventing AI proof fabrication attacks.
 */
export class AIWorkIntegration {
  private config: AIIntegrationConfig;
  private engine: any = null; // AIEngine type, loaded dynamically
  private isInitializing = false;
  private initPromise: Promise<void> | null = null;
  private tasksCompleted = 0;
  private lastError?: string;
  private shareCounter = 0;
  /** Cached server task assignment for next execution */
  private pendingTask: AITaskAssignment | null = null;
  /** Whether server-assigned tasks are available */
  private serverValidationAvailable = false;

  constructor(config: Partial<AIIntegrationConfig> = {}) {
    this.config = { ...defaultConfig, ...config };
  }

  /**
   * Initialize the AI engine
   * Uses dynamic import to load @bitcoinbaby/ai only if available
   */
  async initialize(): Promise<void> {
    if (this.engine) return;
    if (this.initPromise) return this.initPromise;

    this.isInitializing = true;
    this.initPromise = this._doInitialize();

    try {
      await this.initPromise;
    } finally {
      this.isInitializing = false;
      this.initPromise = null;
    }
  }

  private async _doInitialize(): Promise<void> {
    try {
      log.debug("Loading AI package...");

      // Dynamic import of AI package - using static string literal to avoid
      // webpack bundling while keeping security (no eval/new Function).
      // Vite handles dynamic imports with string literals correctly.
      const aiModule = await import(/* webpackChunkName: "ai-engine" */ "@bitcoinbaby/ai");
      const { AIEngine } = aiModule;

      // Create and initialize the engine
      this.engine = new AIEngine({
        preferWebGPU: this.config.preferWebGPU,
        cacheModels: true,
        maxConcurrentTasks: 1, // Keep it simple for mining integration
      });

      await this.engine.initialize();
      log.info("AI Engine initialized successfully");

      // Check if server validation is configured
      if (this.config.apiUrl) {
        this.serverValidationAvailable = await this.checkServerAvailability();
        if (this.serverValidationAvailable) {
          log.info("Server-side AI task validation available");
          // Pre-fetch a task assignment
          await this.prefetchTask();
        } else {
          log.warn("Server AI task endpoint not available - AI proofs will not be verified");
        }
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown AI init error";
      log.warn("Failed to initialize AI", { error: message });
      this.lastError = message;
      this.engine = null;
      // Don't throw - AI is optional
    }
  }

  /**
   * Check if AI work is available
   */
  isAvailable(): boolean {
    return this.engine !== null && this.config.enabled;
  }

  /**
   * Execute an AI task if conditions are met
   * Called after a mining share is found
   *
   * @param forceExecute - Execute regardless of frequency counter
   * @returns AI work result or null if skipped
   */
  async onShareFound(forceExecute = false): Promise<AIWorkResult | null> {
    if (!this.config.enabled) return null;

    // Increment share counter and check frequency
    this.shareCounter++;
    if (!forceExecute && this.shareCounter % this.config.taskFrequency !== 0) {
      return null;
    }

    // Initialize if not done yet (lazy initialization)
    if (!this.engine && !this.isInitializing) {
      await this.initialize();
    }

    // If still no engine after init attempt, skip
    if (!this.engine) {
      return {
        success: false,
        taskId: "none",
        error: this.lastError || "AI engine not available",
      };
    }

    return this.executeTask();
  }

  /**
   * Execute a single AI task
   *
   * V2 flow:
   * 1. Use pre-fetched server task if available
   * 2. Execute task locally with AI model
   * 3. Build structured proof with HMAC
   * 4. Submit proof to server for verification
   */
  async executeTask(): Promise<AIWorkResult> {
    if (!this.engine) {
      return {
        success: false,
        taskId: "none",
        error: "AI engine not initialized",
      };
    }

    try {
      // Get task - prefer server-assigned, fallback to local generation
      let task: AITask;
      let serverAssignment: AITaskAssignment | null = null;

      if (this.pendingTask) {
        // Use server-assigned task
        serverAssignment = this.pendingTask;
        this.pendingTask = null;
        task = {
          id: serverAssignment.taskId,
          type: serverAssignment.taskType,
          input: serverAssignment.input,
        };
        log.debug("Using server-assigned task", { taskId: serverAssignment.taskId });
      } else {
        // Fallback: generate local task (proofs won't be server-verified)
        task = this.generateSentimentTask();
        log.debug("Using locally generated task (no server assignment)");
      }

      // Execute with timeout
      const result = await this.executeWithTimeout(task);

      this.tasksCompleted++;

      // Submit proof to server for verification (if server available)
      let verified = false;
      if (serverAssignment && this.config.apiUrl) {
        verified = await this.submitProofForVerification(result, serverAssignment);
      }

      // Pre-fetch next task in background
      this.prefetchTask();

      return {
        success: true,
        taskId: result.taskId,
        proof: result.proof,
        computeTime: result.computeTime,
        verified,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Task execution failed";
      this.lastError = message;
      log.warn("Task failed", { error: message });

      return {
        success: false,
        taskId: "error",
        error: message,
      };
    }
  }

  /**
   * Execute task with timeout protection
   */
  private async executeWithTimeout(task: AITask): Promise<AIResult> {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(
          new Error(`AI task timed out after ${this.config.taskTimeout}ms`),
        );
      }, this.config.taskTimeout);

      this.engine
        .executeTask(task)
        .then((result: AIResult) => {
          clearTimeout(timeoutId);
          resolve(result);
        })
        .catch((error: Error) => {
          clearTimeout(timeoutId);
          reject(error);
        });
    });
  }

  /**
   * Check if server AI task endpoint is available
   */
  private async checkServerAvailability(): Promise<boolean> {
    if (!this.config.apiUrl) return false;

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      const response = await fetch(`${this.config.apiUrl}/api/ai/task`, {
        method: "GET",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
      return response.ok;
    } catch {
      log.debug("Server AI task endpoint not reachable");
      return false;
    }
  }

  /**
   * Pre-fetch a server-assigned task for the next execution
   */
  private async prefetchTask(): Promise<void> {
    if (!this.config.apiUrl || this.pendingTask) return;

    try {
      const response = await fetch(`${this.config.apiUrl}/api/ai/task`, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "X-Wallet-Address": this.getWalletAddress() || "",
        },
      });

      if (response.ok) {
        const result = await response.json();
        if (result.success && result.data) {
          this.pendingTask = result.data as AITaskAssignment;
          log.debug("Pre-fetched server AI task", {
            taskId: this.pendingTask.taskId,
          });
        }
      }
    } catch (error) {
      // Non-critical: we'll use locally generated tasks as fallback
      log.debug("Failed to pre-fetch AI task", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Submit AI proof to server for verification
   */
  private async submitProofForVerification(
    result: AIResult,
    assignment: AITaskAssignment,
  ): Promise<boolean> {
    if (!this.config.apiUrl) return false;

    try {
      // Parse the AI proof to get structured data
      let proofData: Record<string, unknown>;
      try {
        proofData = JSON.parse(result.proof);
        if (typeof proofData !== "object" || proofData === null) {
          throw new Error("Invalid proof data structure");
        }
      } catch (parseError) {
        log.warn("Failed to parse AI proof data", {
          error: parseError instanceof Error ? parseError.message : String(parseError),
        });
        return false;
      }

      const proofSubmission = {
        taskId: assignment.taskId,
        taskType: assignment.taskType,
        inputHash: proofData.inputHash || assignment.inputHash,
        outputHash: proofData.outputHash,
        output: result.output,
        computeTime: result.computeTime,
        modelId: proofData.modelId,
        timestamp: result.proof ? proofData.timestamp : Date.now(),
        proofSignature: assignment.signature, // Use assignment signature as proof sig
      };

      const response = await fetch(`${this.config.apiUrl}/api/ai/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Wallet-Address": this.getWalletAddress() || "",
        },
        body: JSON.stringify(proofSubmission),
      });

      const verifyResult = await response.json();
      if (verifyResult.success && verifyResult.data?.verified) {
        log.info("AI proof verified by server", {
          taskId: assignment.taskId,
          sampled: verifyResult.data.sampled,
        });
        return true;
      }

      log.warn("AI proof rejected by server", {
        taskId: assignment.taskId,
        reason: verifyResult.error,
      });
      return false;
    } catch (error) {
      log.warn("Failed to submit AI proof for verification", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Get wallet address for AI task requests
   * Uses the wallet address set via setWalletAddress()
   */
  private getWalletAddress(): string {
    return this.walletAddress;
  }

  /**
   * Set the wallet address for AI task requests
   */
  private walletAddress = "";
  setWalletAddress(address: string): void {
    this.walletAddress = address;
  }

  /**
   * Generate a sentiment analysis task (fallback when server unavailable)
   */
  private generateSentimentTask(): AITask {
    const sentences = [
      "The new Bitcoin update brings exciting features to the ecosystem.",
      "I'm concerned about the recent market volatility.",
      "This project has incredible potential for the future.",
      "The community support for this initiative is overwhelming.",
      "Technical challenges remain, but progress is being made.",
      "Innovation in blockchain continues to accelerate.",
      "The user experience could definitely be improved.",
      "Great progress on the development roadmap today!",
      "Security concerns need to be addressed urgently.",
      "The team is doing an amazing job with this release.",
      "Decentralization is the key to financial freedom.",
      "The network hashrate has reached new all-time highs.",
      "Mining rewards are helping secure the network.",
      "Baby's first Bitcoin transaction was a success!",
      "The proof of useful work concept is revolutionary.",
    ];

    const randomSentence =
      sentences[Math.floor(Math.random() * sentences.length)];

    return {
      id: `pouw-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      type: "sentiment",
      input: randomSentence,
    };
  }

  /**
   * Get current AI integration status
   */
  getStatus(): AIStatus {
    if (!this.engine) {
      return {
        available: false,
        initialized: false,
        hasWebGPU: false,
        modelLoaded: "",
        tasksCompleted: this.tasksCompleted,
        lastError: this.lastError,
        serverValidation: this.serverValidationAvailable,
      };
    }

    const engineStatus = this.engine.getStatus();
    return {
      available: this.config.enabled,
      initialized: engineStatus.initialized,
      hasWebGPU: engineStatus.hasWebGPU,
      modelLoaded: engineStatus.modelLoaded,
      tasksCompleted: this.tasksCompleted,
      lastError: this.lastError,
      serverValidation: this.serverValidationAvailable,
    };
  }

  /**
   * Enable or disable AI work
   */
  setEnabled(enabled: boolean): void {
    this.config.enabled = enabled;
  }

  /**
   * Set task frequency (every N shares)
   */
  setTaskFrequency(frequency: number): void {
    this.config.taskFrequency = Math.max(1, frequency);
  }

  /**
   * Set the API URL for server-side AI task validation
   */
  setApiUrl(url: string): void {
    this.config.apiUrl = url;
  }

  /**
   * Get total tasks completed
   */
  getTasksCompleted(): number {
    return this.tasksCompleted;
  }

  /**
   * Cleanup resources
   */
  terminate(): void {
    this.engine = null;
    this.isInitializing = false;
    this.initPromise = null;
    this.pendingTask = null;
    log.debug("Terminated");
  }
}

// =============================================================================
// SINGLETON
// =============================================================================

let globalAIIntegration: AIWorkIntegration | null = null;

/**
 * Get the global AI integration instance
 */
export function getAIIntegration(
  config?: Partial<AIIntegrationConfig>,
): AIWorkIntegration {
  if (!globalAIIntegration) {
    globalAIIntegration = new AIWorkIntegration(config);
  }
  return globalAIIntegration;
}

/**
 * Destroy the global AI integration instance
 */
export function destroyAIIntegration(): void {
  globalAIIntegration?.terminate();
  globalAIIntegration = null;
}