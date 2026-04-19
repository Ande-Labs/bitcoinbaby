# Genesis Babies NFT Contract Build Instructions

## Prerequisites

- Rust with wasm32-wasip1 target: `rustup target add wasm32-wasip1`
- Charms CLI: `cargo install charms-cli`

## Build

```bash
cd packages/bitcoin/contracts/genesis-babies

# Build the contract
charms app build

# Output: ./target/wasm32-wasip1/release/genesis-babies.wasm
```

## Get Verification Key

```bash
charms app vk ./target/wasm32-wasip1/release/genesis-babies.wasm
# Output: 04aab369e6cd3210fde734b175e09c599229548eda5c5b283c18630782583a61
```

## Contract Logic

The genesis-babies contract is ultra-minimal for initial deployment:

```rust
pub fn app_contract(app: &App, _tx: &Transaction, x: &Data, _w: &Data) -> bool {
    check!(app.tag == NFT);
    check!(x.is_empty());
    true
}
```

It accepts:
- `app.tag == NFT` (NFT type, not token)
- Empty public inputs (for genesis mint)
- Any private inputs are ignored

## Deployment

### 1. Deploy via CLI

```bash
# Set your funded testnet4 address
export NFT_WALLET_ADDRESS="tb1p..."
export NFT_FUNDING_UTXO="txid:vout"

# Prove with local prover (BABTC isn't registered on hosted prover)
charms spell prove \
  --spell spells/genesis.yaml \
  --private-inputs /dev/null \
  --app-bins ./target/wasm32-wasip1/release/genesis-babies.wasm \
  --prev-txs <prev_tx_hex> \
  --change-address "${NFT_WALLET_ADDRESS}" \
  --fee-rate 2.0 \
  --chain bitcoin
```

### 2. Deploy via TypeScript

```bash
# Local prover required (BABTC not registered on hosted prover)
MNEMONIC='your twelve words' npx tsx scripts/deploy-nft-standalone.ts
```

### 3. After Deployment

The App ID is derived from the genesis UTXO:
```
app_id = SHA256(genesis_txid + ":" + genesis_vout)
```

Update these files with the real App ID:
- `packages/bitcoin/src/config/testnet4.ts` (GENESIS_BABIES_TESTNET4.appId)
- `apps/workers/wrangler.toml` (NFT_APP_ID)
- `packages/shared/src/config/environment.ts` (GBABY_APP_ID)

## Deployment Info (testnet4)

| Field | Value |
|-------|-------|
| App VK | `04aab369e6cd3210fde734b175e09c599229548eda5c5b283c18630782583a61` |
| App ID | TBD (SHA256 of genesis UTXO after deployment) |
| Network | Bitcoin testnet4 |
| Treasury | `tb1p7kk2fuf8kv5vjftczlezfded94v9ay9s0h7ggd87k5d5ws744lesw7smmu` |

## NFT Parameters

| Parameter | Value | Description |
|-----------|-------|-------------|
| Max Supply | 10,000 | Total NFTs in collection |
| Price | 50,000 sats | Mint price (~€50) |
| Dust Limit | 546 sats | Minimum UTXO for NFT |
| Type | NFT (n/) | Charms NFT tag |

## Future: Enhanced Contract

The current contract is minimal for fast deployment. Future versions will add:
- Token-gated minting (requires BABTC tokens)
- DNA-based trait verification
- Level-up and evolution mechanics
- Work proof integration