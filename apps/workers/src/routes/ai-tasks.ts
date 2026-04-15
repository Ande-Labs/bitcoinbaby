/**
 * AI Task Routes
 *
 * Server-assigned AI tasks for Proof of Useful Work.
 *
 * Endpoints:
 * - GET /api/ai/task - Get a server-assigned AI task
 * - POST /api/ai/verify - Submit AI proof for verification
 * - GET /api/ai/stats - Get verification statistics (admin)
 */

import { Hono } from "hono";
import type { Env } from "../lib/types";
import {
  assignTask,
  verifyAIProof,
  getVerificationStats,
  type AIProofSubmission,
} from "../services/ai-verification";
import { Logger } from "../lib/logger";

const log = new Logger("AITaskRoutes");

/**
 * Validate Bitcoin address format (basic check)
 */
function isValidAddress(address: string): boolean {
  if (!address || typeof address !== "string") return false;
  return (
    address.startsWith("bc1") ||
    address.startsWith("tb1") ||
    address.startsWith("1") ||
    address.startsWith("3") ||
    address.startsWith("bcrt1")
  );
}

export const aiTaskRouter = new Hono<{ Bindings: Env }>();

// =============================================================================
// GET /api/ai/task - Get server-assigned AI task
// =============================================================================

aiTaskRouter.get("/task", async (c) => {
  const address = c.req.header("X-Wallet-Address");

  if (!address || !isValidAddress(address)) {
    return c.json(
      {
        success: false,
        error: "Valid X-Wallet-Address header required",
        timestamp: Date.now(),
      },
      400,
    );
  }

  // Require CLAIM_SECRET_KEY for signing tasks
  const claimSecretKey = c.env.CLAIM_SECRET_KEY || c.env.ADMIN_KEY;
  if (!claimSecretKey) {
    return c.json(
      {
        success: false,
        error: "AI task assignment not available: server not configured",
        timestamp: Date.now(),
      },
      503,
    );
  }

  try {
    const assignment = await assignTask(address, claimSecretKey, c.env.CACHE);
    return c.json({
      success: true,
      data: assignment,
      timestamp: Date.now(),
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to assign task";
    log.warn("Task assignment failed", { error: message, address });
    return c.json(
      {
        success: false,
        error: message,
        timestamp: Date.now(),
      },
      429,
    );
  }
});

// =============================================================================
// POST /api/ai/verify - Submit AI proof for verification
// =============================================================================

aiTaskRouter.post("/verify", async (c) => {
  const address = c.req.header("X-Wallet-Address");

  if (!address || !isValidAddress(address)) {
    return c.json(
      {
        success: false,
        error: "Valid X-Wallet-Address header required",
        timestamp: Date.now(),
      },
      400,
    );
  }

  const claimSecretKey = c.env.CLAIM_SECRET_KEY || c.env.ADMIN_KEY;
  if (!claimSecretKey) {
    return c.json(
      {
        success: false,
        error: "AI verification not available: server not configured",
        timestamp: Date.now(),
      },
      503,
    );
  }

  try {
    const proof = (await c.req.json()) as AIProofSubmission;
    const result = await verifyAIProof(proof, claimSecretKey, address, c.env.CACHE);

    if (result.valid) {
      return c.json({
        success: true,
        data: {
          verified: true,
          sampled: result.sampled || false,
        },
        timestamp: Date.now(),
      });
    }

    return c.json(
      {
        success: false,
        error: result.reason || "AI proof verification failed",
        data: {
          verified: false,
          sampled: result.sampled || false,
        },
        timestamp: Date.now(),
      },
      400,
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Verification failed";
    log.error("AI proof verification error", { error: message, address });
    return c.json(
      {
        success: false,
        error: "Verification processing failed",
        timestamp: Date.now(),
      },
      500,
    );
  }
});

// =============================================================================
// GET /api/ai/stats - Verification statistics (admin)
// =============================================================================

aiTaskRouter.get("/stats", async (c) => {
  const adminKey = c.req.header("X-Admin-Key");
  if (!adminKey || adminKey !== c.env.ADMIN_KEY) {
    return c.json({ success: false, error: "Unauthorized" }, 401);
  }

  return c.json({
    success: true,
    data: getVerificationStats(),
    timestamp: Date.now(),
  });
});