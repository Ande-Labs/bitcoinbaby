/**
 * Configuration Validator
 *
 * Validates environment configuration for BitcoinBaby Workers API
 * Checks required secrets, contract addresses, and critical settings
 */

/**
 * Validation result with detailed error and warning messages
 */
export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Validate environment configuration
 *
 * Checks for:
 * - Required secrets (BATCH_WALLET_SEED, SCROLLS_API_KEY, CLAIM_SECRET_KEY)
 * - Contract configuration (NFT_APP_ID, BABTC_APP_ID, BABTC_APP_VK)
 * - Valid addresses (TREASURY_ADDRESS)
 * - Placeholder values that indicate undeployed contracts
 */
export function validateConfig(env: Record<string, unknown>): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // ============================================================================
  // CRITICAL CONFIGURATION CHECKS (cause failures)
  // ============================================================================

  // Check required secrets
  if (!env.BATCH_WALLET_SEED) {
    errors.push("BATCH_WALLET_SEED is not configured - withdrawals will fail");
  }

  if (!env.SCROLLS_API_KEY) {
    errors.push("SCROLLS_API_KEY is not configured - blockchain operations will fail");
  }

  if (!env.CLAIM_SECRET_KEY) {
    errors.push("CLAIM_SECRET_KEY is not configured - claim signing will fail");
  }

  // Check NFT contract configuration
  const nftAppId = env.NFT_APP_ID as string | undefined;
  if (!nftAppId) {
    errors.push("NFT_APP_ID is not configured - NFT minting will be unavailable");
  } else if (nftAppId === "0000000000000000000000000000000000000000000000000000000000000000") {
    errors.push("NFT_APP_ID is placeholder - NFT contract not deployed");
  }

  // Check BABTC token configuration
  const babtcAppId = env.BABTC_APP_ID as string | undefined;
  const babtcAppVk = env.BABTC_APP_VK as string | undefined;

  if (!babtcAppId || babtcAppId.trim() === "") {
    errors.push("BABTC_APP_ID is not configured - token operations will fail");
  }

  if (!babtcAppVk || babtcAppVk.trim() === "") {
    errors.push("BABTC_APP_VK is not configured - token verification will fail");
  }

  // Check treasury address
  const treasuryAddress = env.TREASURY_ADDRESS as string | undefined;
  if (!treasuryAddress) {
    errors.push("TREASURY_ADDRESS is not configured - treasury operations will fail");
  } else if (!isValidBitcoinAddress(treasuryAddress)) {
    errors.push(`TREASURY_ADDRESS '${treasuryAddress}' is not a valid Bitcoin address`);
  }

  // ============================================================================
  // WARNING CHECKS (non-critical issues)
  // ============================================================================

  // Check environment
  const environment = env.ENVIRONMENT as string | undefined;
  if (environment === "production") {
    // In production, missing optional configs should be warnings
    if (!env.ADMIN_KEY) {
      warnings.push("ADMIN_KEY is not configured - admin endpoints disabled");
    }

    if (!env.FOUNDATION_ADDRESS) {
      warnings.push("FOUNDATION_ADDRESS is not configured - platform fees disabled");
    }
  } else if (environment !== "development") {
    warnings.push(`Unknown ENVIRONMENT: '${environment}' - defaulting to development`);
  }

  // Check prover URL
  const proverUrl = env.PROVER_URL as string | undefined;
  if (!proverUrl || proverUrl.trim() === "") {
    warnings.push("PROVER_URL is not configured - using default Charms prover");
  }

  // Check if NFT verification key is missing (warnings only, not critical)
  if (!env.NFT_APP_VK) {
    warnings.push("NFT_APP_VK is not configured - NFT verification may fail");
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Simple Bitcoin address validation (basic format check)
 *
 * This doesn't do full validation, just checks basic format:
 * - Starts with 'bc1' (bech32) or '1'/'3' (base58)
 * - Reasonable length (25-75 chars)
 * - No spaces or special characters
 */
function isValidBitcoinAddress(address: string): boolean {
  if (!address || typeof address !== "string") {
    return false;
  }

  // Basic format checks
  const lengthOk = address.length >= 25 && address.length <= 75;
  const noSpaces = !address.includes(" ");
  const validPrefix = address.startsWith("bc1") || address.startsWith("tb1") || address.startsWith("1") || address.startsWith("3") ||
    address.startsWith("bcrt1");

  return lengthOk && noSpaces && validPrefix;
}