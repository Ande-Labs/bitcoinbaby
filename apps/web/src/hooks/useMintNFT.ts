/**
 * useMintNFT Hook
 *
 * NFT minting hook for testnet4 production.
 * Uses Charms Prover API for real on-chain NFT minting.
 * Requires connected wallet - no demo mode.
 *
 * Flow:
 * 1. Reserve tokenId from server
 * 2. Generate traits (DNA, bloodline, rarity)
 * 3. Get funding UTXO from wallet
 * 4. Submit to prover API
 * 5. Sign commitTx and spellTx
 * 6. Broadcast both transactions
 * 7. Confirm with server
 */

"use client";

import { useState, useCallback, useMemo } from "react";
import {
  useWalletStore,
  usePendingTxStore,
  getApiClient,
} from "@bitcoinbaby/core";
import {
  createMempoolClient,
  rawTxToPsbt,
  Psbt,
  type Bloodline,
  type BaseType,
  type RarityTier,
  type BabyNFTState,
} from "@bitcoinbaby/bitcoin";

// =============================================================================
// TYPES
// =============================================================================

export interface MintResult {
  success: boolean;
  nft?: BabyNFTState;
  txid?: string;
  spellTxid?: string;
  commitTxid?: string;
  error?: string;
}

export type MintStep =
  | "idle"
  | "checking_prover"
  | "reserving"
  | "generating_traits"
  | "proving"
  | "signing_commit"
  | "signing_spell"
  | "broadcasting_commit"
  | "broadcasting_spell"
  | "confirming"
  | "success"
  | "error";

export interface UseMintNFTReturn {
  isLoading: boolean;
  error: string | null;
  lastMinted: BabyNFTState | null;
  /** Spell transaction ID (NFT location) - also aliased as txid */
  spellTxid: string | null;
  /** @deprecated Use spellTxid instead */
  txid: string | null;
  commitTxid: string | null;
  currentStep: MintStep;
  mint: () => Promise<MintResult>;
  reset: () => void;
  /** Can mint (wallet connected and not loading) */
  canMint: boolean;
  /** Is wallet connected */
  isWalletConnected: boolean;
}

// =============================================================================
// TRAIT GENERATION HELPERS
// =============================================================================

const BLOODLINES: Bloodline[] = ["royal", "warrior", "rogue", "mystic"];

function generateDNA(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function rollBloodline(dna: string): Bloodline {
  const roll = parseInt(dna.substring(4, 6), 16) % 4;
  return BLOODLINES[roll];
}

function rollBaseType(dna: string): BaseType {
  const roll = parseInt(dna.substring(6, 10), 16) % 100;
  if (roll < 1) return "alien"; // 1%
  if (roll < 6) return "robot"; // 5%
  if (roll < 15) return "mystic"; // 9%
  if (roll < 30) return "animal"; // 15%
  return "human"; // 70%
}

function rollRarity(dna: string): RarityTier {
  const roll = parseInt(dna.substring(0, 4), 16) % 1000;
  if (roll < 5) return "mythic"; // 0.5%
  if (roll < 30) return "legendary"; // 2.5%
  if (roll < 100) return "epic"; // 7%
  if (roll < 250) return "rare"; // 15%
  if (roll < 500) return "uncommon"; // 25%
  return "common"; // 50%
}

/**
 * Check if string is a PSBT (vs raw transaction)
 * PSBT magic bytes: 0x70736274ff ("psbt" + 0xff)
 * Can be hex encoded or base64 encoded
 */
function isPsbt(data: string): boolean {
  // Check hex format: 70736274ff
  if (data.toLowerCase().startsWith("70736274ff")) {
    return true;
  }
  // Check base64 format: cHNidP8 (base64 of "psbt\xff")
  if (data.startsWith("cHNidP8")) {
    return true;
  }
  return false;
}

/**
 * Extract raw transaction hex from a signed/finalized PSBT
 * After signing, the wallet returns a PSBT in hex format.
 * We need to extract the final transaction to broadcast.
 */
function extractRawTxFromPsbt(psbtHex: string): string {
  const psbt = Psbt.fromHex(psbtHex);
  return psbt.extractTransaction().toHex();
}

// =============================================================================
// HOOK
// =============================================================================

export function useMintNFT(): UseMintNFTReturn {
  // State
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastMinted, setLastMinted] = useState<BabyNFTState | null>(null);
  const [spellTxid, setSpellTxid] = useState<string | null>(null);
  const [commitTxid, setCommitTxid] = useState<string | null>(null);
  const [currentStep, setCurrentStep] = useState<MintStep>("idle");

  // Wallet
  const wallet = useWalletStore((s) => s.wallet);
  const signPsbt = useWalletStore((s) => s.signPsbt);

  // Pending transactions
  const addTransaction = usePendingTxStore((s) => s.addTransaction);
  const startTracking = usePendingTxStore((s) => s.startTracking);

  // Mempool client for broadcasting
  const mempoolClient = useMemo(
    () => createMempoolClient({ network: "testnet4" }),
    [],
  );

  // Wallet connection check
  const isWalletConnected = Boolean(wallet?.address && signPsbt);

  /**
   * Mint NFT using Charms Prover
   */
  const mint = useCallback(async (): Promise<MintResult> => {
    // Require wallet
    if (!wallet?.address || !signPsbt) {
      return {
        success: false,
        error: "Please connect your wallet first",
      };
    }

    setIsLoading(true);
    setError(null);

    // Step 0: Check prover health before starting
    setCurrentStep("checking_prover");
    const apiClient = getApiClient();

    try {
      const healthResult = await apiClient.checkProverHealth();
      if (!healthResult.success || !healthResult.data?.available) {
        const errorMsg =
          healthResult.data?.error ||
          "Charms prover is currently unavailable. Please try again later.";
        setError(errorMsg);
        setCurrentStep("error");
        setIsLoading(false);
        return {
          success: false,
          error: errorMsg,
        };
      }
      console.log(
        `[MintNFT] Prover health OK (latency: ${healthResult.data.latencyMs}ms)`,
      );
    } catch (healthError) {
      console.warn("[MintNFT] Prover health check failed, proceeding anyway");
      // Don't block on health check failure - prover might still work
    }

    setCurrentStep("reserving");

    // Fetch UTXOs from mempool
    let utxos;
    try {
      utxos = await mempoolClient.getUTXOs(wallet.address);
    } catch (utxoError) {
      const msg =
        utxoError instanceof Error
          ? utxoError.message
          : "Failed to fetch UTXOs";
      setError(`Could not fetch wallet UTXOs: ${msg}`);
      setCurrentStep("error");
      setIsLoading(false);
      return { success: false, error: msg };
    }

    // Check UTXOs
    if (!utxos || utxos.length === 0) {
      setIsLoading(false);
      setCurrentStep("error");
      setError("No UTXOs available. Please fund your wallet.");
      return {
        success: false,
        error: "No UTXOs available. Please fund your wallet.",
      };
    }

    // Find a suitable funding UTXO (at least 2000 sats for fees)
    const fundingUtxo = utxos.find((u: { value: number }) => u.value >= 2000);
    if (!fundingUtxo) {
      setIsLoading(false);
      setCurrentStep("error");
      setError("No UTXO with at least 2000 sats available");
      return {
        success: false,
        error: "No UTXO with at least 2000 sats available",
      };
    }

    // Track reserved token ID and attempt ID for cleanup on error
    let reservedTokenId: number | null = null;
    let attemptId: string | null = null;

    try {
      // Step 1: Reserve next NFT ID from server (now tracks attempt)
      const reserveResult = await apiClient.reserveNFT(wallet.address);

      if (!reserveResult.success || !reserveResult.data) {
        throw new Error(
          reserveResult.error ||
            "Failed to reserve NFT ID - max supply reached?",
        );
      }

      reservedTokenId = reserveResult.data.tokenId;
      attemptId = reserveResult.data.attemptId;
      console.log(
        `[MintNFT] Reserved token ID: ${reservedTokenId} (total: ${reserveResult.data.totalMinted}, attemptId: ${attemptId})`,
      );

      // Step 2: Generate NFT traits
      setCurrentStep("generating_traits");
      const dna = generateDNA();
      const bloodline = rollBloodline(dna);
      const baseType = rollBaseType(dna);
      const rarityTier = rollRarity(dna);

      // Get current block height for genesisBlock
      const blockHeight = await mempoolClient.getBlockHeight();

      const nftState: BabyNFTState = {
        dna,
        bloodline,
        baseType,
        genesisBlock: blockHeight,
        rarityTier,
        tokenId: reservedTokenId,
        level: 1,
        xp: 0,
        totalXp: 0,
        workCount: 0,
        lastWorkBlock: blockHeight,
        evolutionCount: 0,
        tokensEarned: 0n,
      };

      console.log("[MintNFT] Generated traits:", {
        tokenId: reservedTokenId,
        bloodline,
        baseType,
        rarityTier,
      });

      // Step 3: Submit to prover API
      setCurrentStep("proving");

      // Update attempt status to proving
      if (attemptId) {
        apiClient
          .updateMintAttempt(attemptId, "proving")
          .catch((err) =>
            console.warn("[MintNFT] Failed to update attempt:", err),
          );
      }

      console.log("[MintNFT] Submitting to prover...", {
        tokenId: reservedTokenId,
        address: wallet.address,
        fundingUtxo: {
          txid: fundingUtxo.txid,
          vout: fundingUtxo.vout,
          value: fundingUtxo.value,
        },
      });

      let proveResult;
      try {
        proveResult = await apiClient.proveNFT({
          tokenId: reservedTokenId,
          address: wallet.address,
          nftState: {
            ...nftState,
            // API expects tokensEarned as string
            tokensEarned: nftState.tokensEarned.toString(),
          },
          fundingUtxo: {
            txid: fundingUtxo.txid,
            vout: fundingUtxo.vout,
            value: fundingUtxo.value,
          },
        });
        console.log("[MintNFT] Prover response received:", proveResult);
      } catch (proveError) {
        console.error("[MintNFT] Prover request failed:", proveError);
        throw proveError;
      }

      if (!proveResult.success || !proveResult.data) {
        console.error("[MintNFT] Prover returned error:", proveResult);
        throw new Error(
          proveResult.error || "Failed to generate NFT proof from prover",
        );
      }

      const { commitTxHex, spellTxHex } = proveResult.data;

      // Validate prover response structure
      if (!spellTxHex || typeof spellTxHex !== "string" || spellTxHex.length < 20) {
        throw new Error("Invalid prover response: missing or malformed spell transaction");
      }
      if (commitTxHex && (typeof commitTxHex !== "string" || commitTxHex.length < 20)) {
        throw new Error("Invalid prover response: malformed commit transaction");
      }

      console.log("[MintNFT] Prover returned transactions:", {
        commitTxid: proveResult.data.commitTxid,
        spellTxid: proveResult.data.spellTxid,
        hasCommitTx: Boolean(commitTxHex),
        hasSpellTx: Boolean(spellTxHex),
        spellTxPrefix: spellTxHex?.slice(0, 20),
        spellTxLength: spellTxHex?.length,
      });

      // Detect if prover returned PSBT or raw transaction
      const commitIsPsbt = commitTxHex ? isPsbt(commitTxHex) : false;
      const spellIsPsbt = isPsbt(spellTxHex);

      console.log("[MintNFT] Transaction formats:", {
        commitIsPsbt,
        spellIsPsbt,
        // Log first 40 chars for debugging
        spellPrefix: spellTxHex.slice(0, 40),
      });

      let finalCommitHex: string | null = null;
      let finalSpellHex: string = spellTxHex;
      let broadcastCommitTxid: string | null = null;

      // Step 4: Handle commit transaction (if present)
      if (commitTxHex) {
        if (commitIsPsbt) {
          // PSBT needs signing
          setCurrentStep("signing_commit");

          // Update attempt status to signing
          if (attemptId) {
            apiClient
              .updateMintAttempt(attemptId, "signing")
              .catch((err) =>
                console.warn("[MintNFT] Failed to update attempt:", err),
              );
          }

          console.log("[MintNFT] Signing commit PSBT...");

          const signed = await signPsbt(commitTxHex);
          if (!signed) {
            throw new Error("Commit transaction signing was cancelled");
          }
          finalCommitHex = signed;
        } else {
          // Raw transaction - ready to broadcast
          console.log("[MintNFT] Commit is raw TX, skipping signing");
          finalCommitHex = commitTxHex;
        }
      } else {
        console.log(
          "[MintNFT] No commit transaction from prover, skipping commit",
        );
      }

      // Step 5: Handle spell transaction
      if (spellIsPsbt) {
        // Already a PSBT - sign directly
        setCurrentStep("signing_spell");
        console.log("[MintNFT] Signing spell PSBT...");

        const signed = await signPsbt(spellTxHex);
        if (!signed) {
          throw new Error("Spell transaction signing was cancelled");
        }
        finalSpellHex = signed;
      } else {
        // Raw transaction from V11 prover - convert to PSBT and sign
        setCurrentStep("signing_spell");
        console.log("[MintNFT] Converting raw TX to PSBT for signing...");

        try {
          const psbtHex = await rawTxToPsbt(
            spellTxHex,
            fundingUtxo,
            wallet.address,
            mempoolClient,
          );
          console.log("[MintNFT] PSBT created, requesting wallet signature...");

          const signed = await signPsbt(psbtHex);
          if (!signed) {
            throw new Error("Spell transaction signing was cancelled");
          }
          finalSpellHex = signed;
          console.log("[MintNFT] Spell transaction signed successfully");
        } catch (convertError) {
          console.error(
            "[MintNFT] Failed to convert/sign raw TX:",
            convertError,
          );
          throw new Error(
            `Failed to sign transaction: ${convertError instanceof Error ? convertError.message : "Unknown error"}`,
          );
        }
      }

      // Step 6: Broadcast commit transaction (if present)
      if (finalCommitHex) {
        setCurrentStep("broadcasting_commit");

        // Update attempt status to broadcasting
        if (attemptId) {
          apiClient
            .updateMintAttempt(attemptId, "broadcasting")
            .catch((err) =>
              console.warn("[MintNFT] Failed to update attempt:", err),
            );
        }

        console.log("[MintNFT] Broadcasting commit transaction...");

        // Extract raw transaction from signed PSBT if needed
        const commitRawTx = isPsbt(finalCommitHex)
          ? extractRawTxFromPsbt(finalCommitHex)
          : finalCommitHex;

        broadcastCommitTxid =
          await mempoolClient.broadcastTransaction(commitRawTx);
        if (!broadcastCommitTxid) {
          throw new Error("Failed to broadcast commit transaction");
        }
        setCommitTxid(broadcastCommitTxid);
        console.log("[MintNFT] Commit TX broadcast:", broadcastCommitTxid);
      } else {
        console.log("[MintNFT] Skipping commit broadcast (single-tx flow)");
      }

      // Step 7: Broadcast spell transaction
      setCurrentStep("broadcasting_spell");

      // Extract raw transaction from signed PSBT
      // The wallet returns a finalized PSBT in hex, but mempool needs raw TX
      const spellRawTx = isPsbt(finalSpellHex)
        ? extractRawTxFromPsbt(finalSpellHex)
        : finalSpellHex;

      console.log("[MintNFT] Broadcasting spell transaction...", {
        isPsbt: isPsbt(finalSpellHex),
        rawTxPrefix: spellRawTx.slice(0, 20),
      });

      let broadcastSpellTxid: string;
      try {
        broadcastSpellTxid =
          await mempoolClient.broadcastTransaction(spellRawTx);
        if (!broadcastSpellTxid) {
          throw new Error("Failed to broadcast spell transaction");
        }
      } catch (broadcastError) {
        console.error(
          "[MintNFT] Spell broadcast failed:",
          broadcastError instanceof Error
            ? broadcastError.message
            : broadcastError,
        );
        throw broadcastError;
      }
      setSpellTxid(broadcastSpellTxid);

      console.log("[MintNFT] Spell TX broadcast:", broadcastSpellTxid);

      // Track pending transactions
      startTracking();
      if (broadcastCommitTxid) {
        addTransaction(
          broadcastCommitTxid,
          "nft_mint",
          `Genesis Baby #${reservedTokenId} commit`,
        );
      }
      addTransaction(
        broadcastSpellTxid,
        "nft_mint",
        `Genesis Baby #${reservedTokenId} spell`,
      );

      // Step 8: Confirm the mint with server
      setCurrentStep("confirming");

      const nftData = {
        dna: nftState.dna,
        bloodline: nftState.bloodline,
        baseType: nftState.baseType,
        rarityTier: nftState.rarityTier,
        level: nftState.level,
        xp: nftState.xp,
        totalXp: nftState.totalXp,
        workCount: nftState.workCount,
        evolutionCount: nftState.evolutionCount,
      };

      // Confirm mint with retry (non-blocking but resilient)
      const confirmWithRetry = async (retries = 2): Promise<void> => {
        for (let i = 0; i <= retries; i++) {
          try {
            await apiClient.confirmNFTMint(
              reservedTokenId!,
              broadcastSpellTxid,
              wallet.address!,
              nftData,
            );
            return;
          } catch (err) {
            if (i === retries) {
              console.warn(
                "[MintNFT] Failed to confirm mint after retries:",
                err,
              );
            } else {
              await new Promise((r) => setTimeout(r, 2000));
            }
          }
        }
      };
      confirmWithRetry();

      // Update attempt status to confirmed
      if (attemptId) {
        apiClient
          .updateMintAttempt(attemptId, "confirmed", {
            commitTxid: broadcastCommitTxid || undefined,
            spellTxid: broadcastSpellTxid,
          })
          .catch((err) =>
            console.warn("[MintNFT] Failed to update attempt:", err),
          );
      }

      // Clear reservedTokenId on success (no cleanup needed)
      reservedTokenId = null;
      attemptId = null;

      setLastMinted(nftState);
      setCurrentStep("success");

      return {
        success: true,
        nft: nftState,
        txid: broadcastSpellTxid,
        spellTxid: broadcastSpellTxid,
        commitTxid: broadcastCommitTxid || undefined,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Mint failed";
      setError(message);
      setCurrentStep("error");

      // Update attempt status to failed
      if (attemptId) {
        apiClient
          .updateMintAttempt(attemptId, "failed", { error: message })
          .catch((updateErr) =>
            console.warn("[MintNFT] Failed to update attempt:", updateErr),
          );
      }

      // Release reserved token ID if mint failed after reservation
      if (reservedTokenId !== null) {
        console.log(
          `[MintNFT] Releasing reserved token ID ${reservedTokenId} due to error`,
        );
        apiClient
          .releaseNFT(reservedTokenId)
          .catch((releaseErr) =>
            console.warn(
              `[MintNFT] Failed to release token ${reservedTokenId}:`,
              releaseErr,
            ),
          );
      }

      return { success: false, error: message };
    } finally {
      setIsLoading(false);
    }
  }, [wallet, signPsbt, mempoolClient, addTransaction, startTracking]);

  /**
   * Reset state
   */
  const reset = useCallback(() => {
    setIsLoading(false);
    setError(null);
    setLastMinted(null);
    setSpellTxid(null);
    setCommitTxid(null);
    setCurrentStep("idle");
  }, []);

  return {
    isLoading,
    error,
    lastMinted,
    spellTxid,
    txid: spellTxid, // Alias for backward compatibility
    commitTxid,
    currentStep,
    mint,
    reset,
    canMint: isWalletConnected && !isLoading,
    isWalletConnected,
  };
}

export default useMintNFT;
