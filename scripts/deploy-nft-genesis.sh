#!/bin/bash
#
# Genesis Babies NFT Deployment Script
#
# Deploys the NFT contract to Bitcoin testnet4 using Charms CLI.
# The app_id is derived from the genesis UTXO of the deployment transaction.
#
# Requirements:
#   - Charms CLI installed (charms 11.x)
#   - WASM contract built: packages/bitcoin/contracts/genesis-babies/target/wasm32-wasip1/release/genesis-babies.wasm
#   - Funded testnet4 wallet with MNEMONIC env var
#
set -e

# =============================================================================
# CONFIG
# =============================================================================

NFT_APP_VK="04aab369e6cd3210fde734b175e09c599229548eda5c5b283c18630782583a61"
WASM_PATH="./packages/bitcoin/contracts/genesis-babies/target/wasm32-wasip1/release/genesis-babies.wasm"
MEMPOOL_API="https://mempool.space/testnet4/api"

# Treasury address for NFT sales
TREASURY_ADDRESS="tb1p7kk2fuf8kv5vjftczlezfded94v9ay9s0h7ggd87k5d5ws744lesw7smmu"

# Wallet derivation (BIP86 for Taproot)
DERIVATION_PATH="m/86'/1'/0'/0/0"

# =============================================================================
# PRE-CHECKS
# =============================================================================

echo "=========================================="
echo "  GENESIS BABIES NFT DEPLOYMENT"
echo "=========================================="
echo ""
echo "Network: Bitcoin testnet4"
echo "App VK: ${NFT_APP_VK}"
echo "WASM: ${WASM_PATH}"
echo ""

# Check WASM exists
if [ ! -f "$WASM_PATH" ]; then
  echo "[ERROR] WASM binary not found: $WASM_PATH"
  echo "  Build with: cd packages/bitcoin/contracts/genesis-babies && charms app build"
  exit 1
fi

# Verify VK matches WASM
COMPUTED_VK=$(charms app vk "$WASM_PATH" 2>/dev/null | tr -d '\n')
echo "[CHECK] VK from WASM: ${COMPUTED_VK}"
if [ "$COMPUTED_VK" != "$NFT_APP_VK" ]; then
  echo "[ERROR] VK mismatch!"
  echo "  Expected: ${NFT_APP_VK}"
  echo "  Got: ${COMPUTED_VK}"
  echo "  Update NFT_APP_VK in this script and in config files."
  exit 1
fi
echo "  VK verified!"
echo ""

# Check mnemonic
if [ -z "$MNEMONIC" ]; then
  echo "[ERROR] MNEMONIC environment variable not set"
  echo "Usage: MNEMONIC='your twelve words' bash scripts/deploy-nft-genesis.sh"
  exit 1
fi

# =============================================================================
# WALLET SETUP
# =============================================================================

echo "[WALLET] Deriving address from mnemonic..."

# Use bitcoin-cli or a helper to derive the address
# For now, we'll use the charms CLI wallet if available, or manual derivation
WALLET_ADDRESS=$(echo "$MNEMONIC" | charms wallet address --chain bitcoin 2>/dev/null || echo "")

if [ -z "$WALLET_ADDRESS" ]; then
  echo "[INFO] Charms wallet not available, using manual address derivation..."
  echo "[INFO] Set DEPLOYER_ADDRESS env var to your funded testnet4 address"
  WALLET_ADDRESS="${DEPLOYER_ADDRESS:-}"
fi

if [ -z "$WALLET_ADDRESS" ]; then
  echo "[ERROR] No wallet address available."
  echo "  Set DEPLOYER_ADDRESS to your funded testnet4 Taproot address"
  exit 1
fi

echo "  Deployer: ${WALLET_ADDRESS}"

# =============================================================================
# GET UTXO
# =============================================================================

echo ""
echo "[UTXO] Fetching UTXOs for deployment..."
UTXO_JSON=$(curl -s "${MEMPOOL_API}/address/${WALLET_ADDRESS}/utxo" | jq '.[0]')

if [ -z "$UTXO_JSON" ] || [ "$UTXO_JSON" = "null" ]; then
  echo "[ERROR] No UTXOs found for ${WALLET_ADDRESS}"
  echo "  Fund this address with testnet4 BTC first"
  exit 1
fi

TXID=$(echo "$UTXO_JSON" | jq -r '.txid')
VOUT=$(echo "$UTXO_JSON" | jq -r '.vout')
VALUE=$(echo "$UTXO_JSON" | jq -r '.value')
echo "  Genesis UTXO: ${TXID}:${VOUT} (${VALUE} sats)"

# This UTXO will become the app_id after deployment
# app_id = SHA256(UTXO_ID) where UTXO_ID = txid:vout
APP_ID=$(echo -n "${TXID}${VOUT}" | openssl dgst -sha256 | awk '{print $2}')
echo "  Expected App ID: ${APP_ID}"

# Get previous transaction hex
echo ""
echo "[TX] Fetching previous transaction..."
PREV_TX=$(curl -s "${MEMPOOL_API}/tx/${TXID}/hex")
echo "  Got prev tx: ${PREV_TX:0:40}..."

# =============================================================================
# CREATE NFT SPELL
# =============================================================================

echo ""
echo "[SPELL] Creating NFT genesis spell..."

# Get destination values for outputs
DEPLOYER_DEST=$(charms util dest --addr "${WALLET_ADDRESS}" --chain bitcoin 2>/dev/null || echo "")
TREASURY_DEST=$(charms util dest --addr "${TREASURY_ADDRESS}" --chain bitcoin 2>/dev/null || echo "")

# NFT genesis: mint from nothing, public inputs are empty
# The contract checks: app.tag == NFT && x.is_empty()
SPELL_FILE=$(mktemp /tmp/nft-spell.XXXXXX.yaml)
PRIVATE_FILE=$(mktemp /tmp/nft-private.XXXXXX.yaml)

cat > "$SPELL_FILE" << EOF
version: 11
tx:
  ins:
    - "${TXID}:${VOUT}"
  outs:
    - 0: {}
  coins:
    - amount: 546
      dest: ${DEPLOYER_DEST:-${WALLET_ADDRESS}}
app_public_inputs:
  n/${APP_ID}/${NFT_APP_VK}: ~
EOF

# Private inputs: empty for NFT genesis (contract just checks tag and empty public inputs)
cat > "$PRIVATE_FILE" << EOF
n/${APP_ID}/${NFT_APP_VK}: ~
EOF

echo "  Spell file: ${SPELL_FILE}"
cat "$SPELL_FILE"
echo ""
echo "  Private inputs file: ${PRIVATE_FILE}"
cat "$PRIVATE_FILE"

# =============================================================================
# PROVE AND BROADCAST
# =============================================================================

echo ""
echo "[PROVER] Proving NFT genesis spell..."
echo "  WASM: ${WASM_PATH}"
echo ""

charms spell prove \
  --spell "${SPELL_FILE}" \
  --private-inputs "${PRIVATE_FILE}" \
  --app-bins "${WASM_PATH}" \
  --prev-txs "${PREV_TX}" \
  --change-address "${WALLET_ADDRESS}" \
  --fee-rate 2.0 \
  --chain bitcoin

echo ""
echo "=========================================="
echo "  DEPLOYMENT INFO"
echo "=========================================="
echo ""
echo "  NFT App ID: ${APP_ID}"
echo "  NFT App VK: ${NFT_APP_VK}"
echo "  Genesis UTXO: ${TXID}:${VOUT}"
echo ""
echo "  Update these values in:"
echo "    - packages/bitcoin/src/config/testnet4.ts"
echo "    - apps/workers/wrangler.toml"
echo "    - packages/shared/src/config/environment.ts"
echo ""

# Cleanup
rm -f "$SPELL_FILE" "$PRIVATE_FILE"