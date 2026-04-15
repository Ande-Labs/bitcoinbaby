/**
 * BitcoinBaby Workers - Main Entry Point
 *
 * Cloudflare Workers API for:
 * - Virtual balance management
 * - Claim system (user-paid token minting)
 * - Game state synchronization
 * - NFT management and marketplace
 * - Leaderboards
 *
 * 100% FREE on Cloudflare Workers (free tier)
 */

import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import type { Env } from "./lib/types";
import {
  getRedis,
  resetDailyLeaderboard,
  resetWeeklyLeaderboard,
} from "./lib/redis";
import { scheduledLogger } from "./lib/logger";

// Import modular routers
import {
  balanceRouter,
  leaderboardRouter,
  nftRouter,
  adminRouter,
  historyRouter,
  gameRouter,
  claimRouter,
  engagementRouter,
  aiTaskRouter,
} from "./routes";

// Import config validator
import { validateConfig } from "./config/validator";

// Re-export Durable Objects
export { VirtualBalanceDO } from "./durable-objects/virtual-balance";
export { WithdrawPoolDO } from "./durable-objects/withdraw-pool";
export { GameRoomDO } from "./durable-objects/game-room";

// =============================================================================
// CREATE APP
// =============================================================================

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// MIDDLEWARE
// =============================================================================

// CORS for frontend
// SECURITY: No wildcards with credentials - list exact origins
app.use(
  "*",
  cors({
    origin: (origin) => {
      const allowedOrigins = [
        "http://localhost:3000",
        "http://localhost:3001",
        "https://bitcoinbaby.app",
        "https://www.bitcoinbaby.app",
        "https://bitcoinbaby.vercel.app",
      ];

      if (!origin) return allowedOrigins[0];

      if (allowedOrigins.includes(origin)) {
        return origin;
      }

      // Allow bitcoinbaby.app subdomains
      if (/^https:\/\/[a-z0-9-]+\.bitcoinbaby\.app$/.test(origin)) {
        return origin;
      }

      // Allow Vercel preview deployments
      if (/^https:\/\/bitcoinbaby-[a-z0-9-]+\.vercel\.app$/.test(origin)) {
        return origin;
      }

      return null;
    },
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "X-Request-Id",
      "X-Wallet-Address",
      "X-Admin-Key",
    ],
    exposeHeaders: ["X-Request-Id"],
    maxAge: 86400,
    credentials: true,
  }),
);

// Request logging
app.use("*", logger());

// Request ID middleware
app.use("*", async (c, next) => {
  const requestId = crypto.randomUUID();
  c.header("X-Request-Id", requestId);
  await next();
});

// Metrics middleware (must be after request ID)
import { metricsMiddleware } from "./lib/middleware";
app.use("*", metricsMiddleware);

// =============================================================================
// HEALTH & STATUS & METRICS
// =============================================================================

app.get("/", (c) => {
  return c.json({
    name: "BitcoinBaby API",
    version: "2.0.0",
    status: "healthy",
    timestamp: Date.now(),
  });
});

app.get("/health", async (c) => {
  const checks: Record<string, "ok" | "error" | "unknown"> = {
    api: "ok",
    redis: "unknown",
    kv: "unknown",
  };

  // Check Redis connectivity
  try {
    const redis = getRedis(c.env);
    if (redis) {
      await redis.ping();
      checks.redis = "ok";
    }
  } catch {
    checks.redis = "error";
  }

  // Check KV availability
  try {
    if (c.env.CACHE) {
      // Simple read test
      await c.env.CACHE.get("health-check-test");
      checks.kv = "ok";
    }
  } catch {
    checks.kv = "error";
  }

  const allHealthy = Object.values(checks).every(
    (v) => v === "ok" || v === "unknown",
  );

  return c.json(
    {
      status: allHealthy ? "healthy" : "degraded",
      environment: c.env.ENVIRONMENT,
      version: "2.0.0",
      checks,
      timestamp: Date.now(),
    },
    allHealthy ? 200 : 503,
  );
});

/**
 * Detailed health check with configuration validation
 *
 * Checks:
 * - Configuration validation (secrets, contracts, addresses)
 * - Charms prover API reachability
 * - KV namespace accessibility
 * - Redis connectivity (if configured)
 */
app.get("/health/detailed", async (c) => {
  const startTime = Date.now();
  const detailedChecks: Record<string, {
    status: "ok" | "error" | "warning" | "unknown";
    message?: string;
    error?: unknown;
  }> = {};

  // ===========================================================================
  // CONFIGURATION VALIDATION
  // ===========================================================================
  try {
    const validation = validateConfig(c.env as unknown as Record<string, unknown>);

    if (validation.errors.length > 0) {
      detailedChecks.config = {
        status: "error",
        message: `Configuration errors: ${validation.errors.join("; ")}`,
      };
    } else if (validation.warnings.length > 0) {
      detailedChecks.config = {
        status: "warning",
        message: `Configuration warnings: ${validation.warnings.join("; ")}`,
      };
    } else {
      detailedChecks.config = { status: "ok", message: "Configuration valid" };
    }
  } catch (error) {
    detailedChecks.config = {
      status: "error",
      message: "Configuration validation failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  // ===========================================================================
  // CHARMS PROVER HEALTH CHECK
  // ===========================================================================
  try {
    const proverUrl = c.env.PROVER_URL || "https://v11.charms.dev";

    // Prover API uses POST at /spells/prove, so we check reachability
    // by sending an empty POST and verifying we get a JSON error response
    // (not a connection error). A 400 with a JSON body means the API is up.
    const proverEndpoint = `${proverUrl.replace(/\/$/, "")}/spells/prove`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
      const response = await fetch(proverEndpoint, {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      clearTimeout(timeoutId);

      // The prover returns errors for invalid requests, which is fine —
      // it means the API is alive and processing requests.
      if (response.ok || response.status === 400 || response.status === 422) {
        detailedChecks.prover = {
          status: "ok",
          message: `Prover reachable at ${proverUrl}`,
        };
      } else {
        detailedChecks.prover = {
          status: "warning",
          message: `Prover returned unexpected status ${response.status}`,
        };
      }
    } catch (fetchError) {
      clearTimeout(timeoutId);
      throw fetchError;
    }
  } catch (error) {
    detailedChecks.prover = {
      status: "error",
      message: `Prover unreachable: ${error instanceof Error ? error.message : String(error)}`,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  // ===========================================================================
  // KV NAMESPACE CHECK
  // ===========================================================================
  try {
    if (c.env.CACHE) {
      // Test read and write
      const testKey = `health-check-${crypto.randomUUID()}`;
      await c.env.CACHE.put(testKey, "test-value", { expirationTtl: 60 });
      const value = await c.env.CACHE.get(testKey);

      if (value === "test-value") {
        detailedChecks.kv = { status: "ok", message: "KV read/write successful" };
        // Clean up
        await c.env.CACHE.delete(testKey);
      } else {
        detailedChecks.kv = {
          status: "error",
          message: "KV write/read mismatch"
        };
      }
    } else {
      detailedChecks.kv = { status: "unknown", message: "KV not configured" };
    }
  } catch (error) {
    detailedChecks.kv = {
      status: "error",
      message: `KV operation failed: ${error instanceof Error ? error.message : String(error)}`,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  // ===========================================================================
  // REDIS CONNECTIVITY CHECK
  // ===========================================================================
  try {
    const redis = getRedis(c.env);
    if (redis) {
      const pingResult = await redis.ping();
      if (pingResult === "PONG") {
        detailedChecks.redis = { status: "ok", message: "Redis ping successful" };
      } else {
        detailedChecks.redis = {
          status: "error",
          message: `Redis unexpected response: ${pingResult}`
        };
      }
    } else {
      detailedChecks.redis = { status: "unknown", message: "Redis not configured" };
    }
  } catch (error) {
    detailedChecks.redis = {
      status: "error",
      message: `Redis connection failed: ${error instanceof Error ? error.message : String(error)}`,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  // ===========================================================================
  // OVERALL STATUS DETERMINATION
  // ===========================================================================
  const criticalChecks = ["config", "prover", "kv"];
  const hasCriticalErrors = criticalChecks.some(
    (check) => detailedChecks[check]?.status === "error"
  );

  const status = hasCriticalErrors ? "unhealthy" : "healthy";
  const httpStatus = hasCriticalErrors ? 503 : 200;

  return c.json(
    {
      status,
      environment: c.env.ENVIRONMENT,
      version: "2.0.0",
      uptime: Date.now() / 1000,
      responseTimeMs: Date.now() - startTime,
      checks: detailedChecks,
      timestamp: Date.now(),
    },
    httpStatus,
  );
});

// Metrics endpoint (JSON summary)
import { metrics } from "./lib/metrics";

app.get("/metrics", (c) => {
  return c.json({
    success: true,
    data: metrics.summary(),
    timestamp: Date.now(),
  });
});

// Prometheus-compatible metrics endpoint
app.get("/metrics/prometheus", (c) => {
  c.header("Content-Type", "text/plain; charset=utf-8");
  return c.text(metrics.toPrometheus());
});

// =============================================================================
// MOUNT MODULAR ROUTERS
// =============================================================================

// Balance management
app.route("/api/balance", balanceRouter);

// Leaderboards
app.route("/api/leaderboard", leaderboardRouter);

// NFT management and marketplace
app.route("/api/nft", nftRouter);

// Game rooms (WebSocket + HTTP)
app.route("/api/game", gameRouter);

// Admin endpoints
app.route("/api/admin", adminRouter);

// Transaction history
app.route("/api/history", historyRouter);

// Claim system - Server-Assisted (simplified UX)
app.route("/api/claim", claimRouter);

// Engagement tracking (daily login, baby care, play time)
app.route("/api/engagement", engagementRouter);

// AI task assignment and verification (PoUW)
app.route("/api/ai", aiTaskRouter);

// =============================================================================
// SCHEDULED TASKS (Cron)
// =============================================================================

async function handleScheduled(event: ScheduledEvent, env: Env): Promise<void> {
  const hour = new Date(event.scheduledTime).getUTCHours();
  const dayOfWeek = new Date(event.scheduledTime).getUTCDay();
  const dayOfMonth = new Date(event.scheduledTime).getUTCDate();

  scheduledLogger.info("Running scheduled tasks", {
    hour,
    dayOfWeek,
    dayOfMonth,
  });

  // ==========================================================================
  // LEADERBOARD RESET
  // ==========================================================================

  // Daily leaderboard reset - every day at midnight UTC
  if (hour === 0) {
    scheduledLogger.info("Resetting daily leaderboard");
    try {
      const redis = getRedis(env);
      await resetDailyLeaderboard(redis);
      scheduledLogger.info("Daily leaderboard reset complete");
    } catch (error) {
      scheduledLogger.error("Failed to reset daily leaderboard", error);
    }
  }

  // Weekly leaderboard reset - Sunday at midnight UTC
  if (dayOfWeek === 0 && hour === 0) {
    scheduledLogger.info("Resetting weekly leaderboard");
    try {
      const redis = getRedis(env);
      await resetWeeklyLeaderboard(redis);
      scheduledLogger.info("Weekly leaderboard reset complete");
    } catch (error) {
      scheduledLogger.error("Failed to reset weekly leaderboard", error);
    }
  }

  // ==========================================================================
  // CLAIM SYSTEM MAINTENANCE
  // ==========================================================================

  // Expire old claims every 6 hours
  if (hour % 6 === 0) {
    scheduledLogger.info("Running claim maintenance");
    try {
      // Call internal cleanup endpoint
      const response = await app.fetch(
        new Request("http://internal/api/claim/cleanup", { method: "POST" }),
        env,
      );
      const result = (await response.json()) as { expiredCount?: number };
      scheduledLogger.info("Claim maintenance complete", {
        expiredCount: result.expiredCount || 0,
      });
    } catch (error) {
      scheduledLogger.error("Claim maintenance failed", error);
    }
  }

  // Retry failed mints every hour
  if (hour % 1 === 0) {
    try {
      const response = await app.fetch(
        new Request("http://internal/api/claim/retry-failed", {
          method: "POST",
        }),
        env,
      );
      const result = (await response.json()) as { retriedCount?: number };
      if ((result.retriedCount ?? 0) > 0) {
        scheduledLogger.info("Retried failed mints", {
          retriedCount: result.retriedCount,
        });
      }
    } catch (error) {
      scheduledLogger.error("Failed mint retry failed", error);
    }
  }
}

// =============================================================================
// EXPORTS
// =============================================================================

export default {
  fetch: app.fetch,
  scheduled: handleScheduled,
};
