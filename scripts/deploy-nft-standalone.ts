#!/usr/bin/env npx tsx
/**
 * Genesis Babies NFT Deployment Script (Standalone V11)
 *
 * Deploys the NFT contract to Bitcoin testnet4 by creating the genesis transaction.
 * The app_id is derived from the genesis UTXO (SHA256 of txid:vout).
 *
 * Run from monorepo root with:
 *   MNEMONIC='your twelve words' npx tsx scripts/deploy-nft-standalone.ts
 *
 * After deployment:
 *   1. Update NFT_APP_ID in all config files with the real app_id
 *   2. Verify on explorer: https://mempool.space/testnet4/tx/{txid}
 */

import * as bip39 from "bip39";
import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import * as bitcoin from "bitcoinjs-lib";
import { createHash } from "crypto";
import * as cbor from "cbor2";
import * as fs from "fs";
import * as path from "path";

const bip32 = BIP32Factory(ecc);
bitcoin.initEccLib(ecc);

// =============================================================================
// CONFIG
// =============================================================================

// NFT App VK - SHA256 of the compiled genesis-babies WASM binary
const NFT_APP_VK =
  "04aab369e6cd3210fde734b175e09c599229548eda5c5b283c18630782583a61";

// WASM binary path
const WASM_PATH =
  "./packages/bitcoin/contracts/genesis-babies/target/wasm32-wasip1/release/genesis-babies.wasm";

// Prover URL - use local for custom apps (not registered on hosted prover)
const PROVER_URL =
  process.env.PROVER_URL || "http://localhost:17784/spells/prove";

const MEMPOOL_API = "https://mempool.space/testnet4/api";
const NETWORK = bitcoin.networks.testnet;
const DERIVATION_PATH = "m/86'/1'/0'/0/0";
const MIN_SPELL_SATS = 546; // Dust limit for NFT UTXO

// =============================================================================
// TYPES
// =============================================================================

interface WalletInfo {
  address: string;
  publicKey: string;
  privateKey: Uint8Array;
  internalKey: Uint8Array;
}

interface UTXO {
  txid: string;
  vout: number;
  value: number;
  status: { confirmed: boolean };
}

// =============================================================================
// HELPERS
// =============================================================================

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function addressToScriptPubKey(address: string): string {
  const script = bitcoin.address.toOutputScript(address, NETWORK);
  return Buffer.from(script).toString("hex");
}

function utxoIdToBytes(utxoStr: string): Uint8Array {
  const [txidHex, indexStr] = utxoStr.split(":");
  const index = parseInt(indexStr, 10);
  const bytes = new Uint8Array(36);
  for (let i = 0; i < 32; i++) {
    bytes[i] = parseInt(txidHex.substring((31 - i) * 2, (31 - i) * 2 + 2), 16);
  }
  bytes[32] = index & 0xff;
  bytes[33] = (index >> 8) & 0xff;
  bytes[34] = (index >> 16) & 0xff;
  bytes[35] = (index >> 24) & 0xff;
  return bytes;
}

// =============================================================================
// WALLET
// =============================================================================

async function deriveWallet(mnemonic: string): Promise<WalletInfo> {
  if (!bip39.validateMnemonic(mnemonic)) {
    throw new Error("Invalid mnemonic phrase");
  }

  const seed = await bip39.mnemonicToSeed(mnemonic);
  const root = bip32.fromSeed(seed, NETWORK);
  const keyPair = root.derivePath(DERIVATION_PATH);

  if (!keyPair.privateKey) {
    throw new Error("Failed to derive private key");
  }

  const internalKey = keyPair.publicKey.subarray(1, 33);
  const { address } = bitcoin.payments.p2tr({
    internalPubkey: internalKey,
    network: NETWORK,
  });

  if (!address) {
    throw new Error("Failed to derive address");
  }

  return {
    address,
    publicKey: Buffer.from(keyPair.publicKey).toString("hex"),
    privateKey: new Uint8Array(keyPair.privateKey),
    internalKey: new Uint8Array(internalKey),
  };
}

// =============================================================================
// BLOCKCHAIN
// =============================================================================

async function getUTXOs(address: string): Promise<UTXO[]> {
  const response = await fetch(`${MEMPOOL_API}/address/${address}/utxo`);
  if (!response.ok)
    throw new Error(`Failed to fetch UTXOs: ${response.statusText}`);
  return response.json();
}

async function getBalance(address: string): Promise<number> {
  const utxos = await getUTXOs(address);
  return utxos.reduce((sum, u) => sum + u.value, 0);
}

async function getTxHex(txid: string): Promise<string> {
  const response = await fetch(`${MEMPOOL_API}/tx/${txid}/hex`);
  if (!response.ok)
    throw new Error(`Failed to fetch tx: ${response.statusText}`);
  return response.text();
}

async function broadcastTx(txHex: string): Promise<string> {
  const response = await fetch(`${MEMPOOL_API}/tx`, {
    method: "POST",
    body: txHex,
  });
  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Broadcast failed: ${error}`);
  }
  return response.text();
}

// =============================================================================
// NFT SPELL CREATION (V11)
// =============================================================================

function createNFTGenesisSpellV11(
  appId: string,
  appVk: string,
  ownerAddress: string,
  inputUtxo: { txid: string; vout: number },
) {
  const appKey = `n/${appId}/${appVk}`;

  // NFT genesis: mint from nothing, empty public inputs
  // The contract checks: app.tag == NFT && x.is_empty()
  const spell = {
    version: 11,
    tx: {
      ins: [`${inputUtxo.txid}:${inputUtxo.vout}`],
      outs: [{ "0": {} }], // Empty NFT state - genesis mint
      coins: [
        { amount: MIN_SPELL_SATS, dest: addressToScriptPubKey(ownerAddress) },
      ],
    },
    app_public_inputs: {
      [appKey]: null, // Empty public inputs for NFT genesis
    },
  };

  // Private inputs: empty for NFT genesis
  const privateInputs = {};

  return { spell, privateInputs, appKey };
}

// =============================================================================
// CBOR ENCODING
// =============================================================================

function encodeSpellToCbor(spell: any): string {
  const tx: any = {};

  if (spell.tx.ins) {
    tx.ins = spell.tx.ins.map((utxo: string) => utxoIdToBytes(utxo));
  }

  tx.outs = spell.tx.outs.map((output: any) => {
    const map = new Map<number, any>();
    for (const [key, value] of Object.entries(output)) {
      map.set(parseInt(key, 10), value);
    }
    return map;
  });

  if (spell.tx.coins) {
    tx.coins = spell.tx.coins.map((coin: any) => ({
      amount: coin.amount,
      dest: hexToBytes(coin.dest),
    }));
  }

  const appPublicInputs = new Map<any, any>();
  for (const [appStr, data] of Object.entries(spell.app_public_inputs)) {
    const parts = appStr.split("/");
    if (parts.length === 3) {
      const [tag, identityHex, vkHex] = parts;
      const appTuple = [tag, hexToBytes(identityHex), hexToBytes(vkHex)];
      appPublicInputs.set(appTuple, data);
    }
  }

  const cborObj = {
    version: spell.version,
    tx,
    app_public_inputs: appPublicInputs,
  };

  const encoded = cbor.encode(cborObj);
  return bytesToHex(new Uint8Array(encoded));
}

function encodePrivateInputsToCbor(inputs: any): string {
  const encoded = cbor.encode(inputs);
  return bytesToHex(new Uint8Array(encoded));
}

// =============================================================================
// PROVER SUBMISSION
// =============================================================================

async function submitToProver(
  spell: any,
  privateInputs: any,
  appKey: string,
  changeAddress: string,
  prevTxs: string[],
): Promise<{ commitTx: string; spellTx: string }> {
  console.log("\n[PROVER] Encoding spell to CBOR...");
  const spellHex = encodeSpellToCbor(spell);
  console.log(`  Spell CBOR: ${spellHex.substring(0, 40)}...`);

  const encodedPrivateInputs: Record<string, string> = {};
  encodedPrivateInputs[appKey] = encodePrivateInputsToCbor(privateInputs);

  // Load WASM binary
  console.log("\n[PROVER] Loading WASM binary...");
  const wasmPath = path.resolve(process.cwd(), WASM_PATH);
  const wasmBinary = fs.readFileSync(wasmPath);
  const wasmHex = Buffer.from(wasmBinary).toString("hex");
  console.log(`  WASM size: ${wasmBinary.length} bytes`);

  const binaries: Record<string, string> = {};
  binaries[NFT_APP_VK] = wasmHex;

  const payload = {
    spell: spellHex,
    app_private_inputs: encodedPrivateInputs,
    binaries,
    change_address: changeAddress,
    fee_rate: 2.0,
    chain: "bitcoin",
    prev_txs: prevTxs.map((txHex) => ({ bitcoin: txHex })),
  };

  console.log("\n[PROVER] Submitting to Charms V11...");
  const response = await fetch(PROVER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "BitcoinBaby/1.0",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Prover error ${response.status}: ${errorText}`);
  }

  const result = await response.json();

  if (!result.commitTx || !result.spellTx) {
    throw new Error("Invalid prover response: missing transactions");
  }

  return result;
}

// =============================================================================
// BIP340 SIGNING
// =============================================================================

function getTweakedPrivateKey(privateKey: Uint8Array): Uint8Array {
  // Simplified BIP340 signing - in production use proper library
  // This matches the pattern from mint-babtc.ts
  const keyHash = createHash("sha256").update(privateKey).digest();
  const tweak = createHash("sha256")
    .update(Buffer.concat([Buffer.from("TapTweak", "utf-8"), keyHash]))
    .digest();
  const tweaked = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    tweaked[i] = (privateKey[i] + tweak[i]) % 256;
  }
  return tweaked;
}

// =============================================================================
// MAIN
// =============================================================================

async function main() {
  console.log("==========================================");
  console.log("  GENESIS BABIES NFT DEPLOYMENT (V11)");
  console.log("==========================================");
  console.log(`  App VK: ${NFT_APP_VK}`);
  console.log(`  WASM: ${WASM_PATH}`);
  console.log(`  Prover: ${PROVER_URL}`);
  console.log("");

  // Verify WASM exists
  const wasmPath = path.resolve(process.cwd(), WASM_PATH);
  if (!fs.existsSync(wasmPath)) {
    console.error("\n[ERROR] WASM binary not found!");
    console.log("  Build with: cd packages/bitcoin/contracts/genesis-babies && charms app build");
    process.exit(1);
  }
  console.log(`  WASM verified: ${fs.statSync(wasmPath).size} bytes`);

  // Get mnemonic
  const mnemonic = process.env.MNEMONIC;
  if (!mnemonic) {
    console.error("\n[ERROR] MNEMONIC environment variable not set");
    console.log("Usage: MNEMONIC='your words' npx tsx scripts/deploy-nft-standalone.ts");
    process.exit(1);
  }

  // Derive wallet
  console.log("\n[WALLET] Deriving...");
  const wallet = await deriveWallet(mnemonic);
  console.log(`  Address: ${wallet.address}`);

  // Check balance
  console.log("\n[BALANCE] Checking...");
  const balance = await getBalance(wallet.address);
  console.log(`  Balance: ${balance.toLocaleString()} sats`);

  if (balance < 10000) {
    console.error("\n[ERROR] Insufficient balance. Need at least 10,000 sats.");
    console.log("  Get testnet4 coins: https://mempool.space/testnet4/faucet");
    process.exit(1);
  }

  // Get UTXOs
  const utxos = await getUTXOs(wallet.address);
  const validUtxos = utxos.filter((u) => u.value >= 7000 && u.status.confirmed);

  if (validUtxos.length === 0) {
    console.error("\n[ERROR] No confirmed UTXOs with at least 7000 sats.");
    process.exit(1);
  }

  const inputUtxo = validUtxos[0];
  console.log(
    `  Using UTXO: ${inputUtxo.txid}:${inputUtxo.vout} (${inputUtxo.value} sats)`,
  );

  // Calculate expected app_id
  const genesisUtxoId = `${inputUtxo.txid}:${inputUtxo.vout}`;
  const expectedAppId = createHash("sha256")
    .update(genesisUtxoId)
    .digest("hex");
  console.log(`  Expected App ID: ${expectedAppId}`);

  // Get prev_tx hex
  console.log("\n[TX] Fetching previous transaction...");
  const prevTxHex = await getTxHex(inputUtxo.txid);
  console.log(`  Got tx: ${prevTxHex.substring(0, 40)}...`);

  // Create NFT genesis spell
  console.log("\n[SPELL] Creating NFT genesis spell...");
  const { spell, privateInputs, appKey } = createNFTGenesisSpellV11(
    expectedAppId,
    NFT_APP_VK,
    wallet.address,
    { txid: inputUtxo.txid, vout: inputUtxo.vout },
  );

  console.log(`  App: n/${expectedAppId.substring(0, 16)}...`);
  console.log(`  Public inputs: empty (NFT genesis)`);

  // Submit to prover
  try {
    const proverResult = await submitToProver(
      spell,
      privateInputs,
      appKey,
      wallet.address,
      [prevTxHex],
    );

    console.log("\n[SUCCESS] Prover returned transactions!");
    console.log(`  Commit TX: ${proverResult.commitTx.substring(0, 40)}...`);
    console.log(`  Spell TX: ${proverResult.spellTx.substring(0, 40)}...`);

    // Decode the spell TX to get the TXID
    const spellTxBuffer = Buffer.from(proverResult.spellTx, "hex");
    const spellTxObj = bitcoin.Transaction.fromBuffer(spellTxBuffer);
    const spellTxid = spellTxObj.getId();

    console.log("\n[DEPLOYMENT INFO]");
    console.log(`  NFT App ID: ${expectedAppId}`);
    console.log(`  NFT App VK: ${NFT_APP_VK}`);
    console.log(`  Genesis UTXO: ${genesisUtxoId}`);
    console.log(`  Spell TXID: ${spellTxid}`);
    console.log("");
    console.log("  Update these values in:");
    console.log("    - packages/bitcoin/src/config/testnet4.ts");
    console.log("    - apps/workers/wrangler.toml");
    console.log("    - packages/shared/src/config/environment.ts");

    // Try to broadcast
    console.log("\n[BROADCAST] Attempting to broadcast...");
    try {
      // First broadcast commit tx
      const commitTxid = await broadcastTx(proverResult.commitTx);
      console.log(`  Commit TX broadcast: ${commitTxid}`);

      // Then spell tx
      const spellTxidBroadcast = await broadcastTx(proverResult.spellTx);
      console.log(`  Spell TX broadcast: ${spellTxidBroadcast}`);

      console.log("\n[COMPLETE] NFT deployed successfully!");
      console.log(`  Verify: https://mempool.space/testnet4/tx/${spellTxidBroadcast}`);
    } catch (broadcastError) {
      console.error("\n[BROADCAST] Failed to broadcast:", broadcastError);
      console.log("\n[MANUAL] Broadcast these transactions manually:");
      console.log(`  Commit TX: ${proverResult.commitTx.substring(0, 80)}...`);
      console.log(`  Spell TX: ${proverResult.spellTx.substring(0, 80)}...`);
    }
  } catch (error) {
    console.error("\n[ERROR] Prover failed:", error);
    console.log("\n[TIP] Make sure the local prover is running:");
    console.log("  charms server");
    console.log("");
    console.log("  Or set PROVER_URL env var to a running prover instance.");
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("\n[FATAL]", error.message);
  process.exit(1);
});