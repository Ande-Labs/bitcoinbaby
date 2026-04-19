#!/usr/bin/env npx tsx
/**
 * Sign and broadcast a Taproot key-path transaction using BIP340 Schnorr
 *
 * Uses bitcoinjs-lib's hashForWitnessV1() for correct BIP341 sighash computation
 * and @noble/secp256k1 for Schnorr signing with TapTweak.
 *
 * Usage: MNEMONIC='...' npx tsx sign-and-broadcast.ts <unsigned_tx_hex> [prev_tx_hex]
 */

import * as bip39 from "bip39";
import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import * as bitcoin from "bitcoinjs-lib";
import * as secp256k1 from "@noble/secp256k1";
import { sha256 } from "@noble/hashes/sha256";
import { hmac } from "@noble/hashes/hmac";
import { createHash } from "crypto";

// Configure @noble/secp256k1 hash functions (required for Node.js)
secp256k1.hashes.sha256 = sha256;
secp256k1.hashes.hmacSha256 = (key: Uint8Array, ...msgs: Uint8Array[]) =>
  hmac(sha256, key, secp256k1.utils.concatBytes(...msgs));
secp256k1.schnorr.sha256 = sha256;

const { schnorr } = secp256k1;

const bip32 = BIP32Factory(ecc);
bitcoin.initEccLib(ecc);

const MNEMONIC = process.env.MNEMONIC!;
const NETWORK = bitcoin.networks.testnet;
const DERIVATION_PATH = "m/86'/1'/0'/0/0";
const MEMPOOL_API = "https://mempool.space/testnet4/api";

// secp256k1 curve order
const CURVE_ORDER = BigInt(
  "0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141",
);

function modN(n: bigint): bigint {
  return ((n % CURVE_ORDER) + CURVE_ORDER) % CURVE_ORDER;
}

// BIP340 tagged hash: SHA256(SHA256(tag) || SHA256(tag) || msg)
function taggedHash(tag: string, msg: Buffer): Buffer {
  const tagHash = createHash("sha256").update(tag).digest();
  return createHash("sha256")
    .update(Buffer.concat([tagHash, tagHash, msg]))
    .digest();
}

async function main() {
  const unsignedTxHex = process.argv[2];
  if (!unsignedTxHex) {
    console.error(
      "Usage: MNEMONIC='...' npx tsx sign-and-broadcast.ts <unsigned_tx_hex> [prev_tx_hex]",
    );
    process.exit(1);
  }

  const prevTxHexArg = process.argv[3];

  // Derive wallet
  const seed = await bip39.mnemonicToSeed(MNEMONIC);
  const root = bip32.fromSeed(seed, NETWORK);
  const keyPair = root.derivePath(DERIVATION_PATH);
  if (!keyPair.privateKey) throw new Error("No private key");

  const rawPrivKey = keyPair.privateKey;
  const fullPubKey = keyPair.publicKey;
  const internalKeyXOnly = fullPubKey.subarray(1, 33);

  // Derive the P2TR address for verification
  const p2tr = bitcoin.payments.p2tr({
    internalPubkey: Buffer.from(internalKeyXOnly),
    network: NETWORK,
  });
  console.log(`Wallet address: ${p2tr.address}`);

  // Parse unsigned transaction
  const unsignedTx = bitcoin.Transaction.fromHex(unsignedTxHex);
  const inputTxid = Buffer.from(unsignedTx.ins[0].hash)
    .reverse()
    .toString("hex");
  console.log(`Input UTXO: ${inputTxid}:${unsignedTx.ins[0].index}`);

  // Fetch previous transaction
  let prevTxHex: string;
  if (prevTxHexArg) {
    prevTxHex = prevTxHexArg;
  } else {
    console.log("Fetching previous transaction...");
    const resp = await fetch(`${MEMPOOL_API}/tx/${inputTxid}/hex`);
    if (!resp.ok) throw new Error(`Failed to fetch prev tx: ${resp.status}`);
    prevTxHex = await resp.text();
  }

  const prevTx = bitcoin.Transaction.fromHex(prevTxHex.trim());
  const prevOutput = prevTx.outs[unsignedTx.ins[0].index];
  console.log(
    `Spent output: ${prevOutput.value} sats, script: ${prevOutput.script.toString("hex")}`,
  );

  // Compute BIP341 sighash using bitcoinjs-lib's hashForWitnessV1
  const signingScripts = [Buffer.from(prevOutput.script)];
  const values = [prevOutput.value];

  const sighash = unsignedTx.hashForWitnessV1(
    0,
    signingScripts,
    values,
    bitcoin.Transaction.SIGHASH_DEFAULT,
  );
  console.log(`Sighash: ${sighash.toString("hex")}`);

  // Compute the tweaked private key for Taproot key path spending
  // Step 1: If public key has odd Y, negate the private key (BIP340)
  let internalPrivKey: bigint;
  const rawPrivInt = BigInt("0x" + Buffer.from(rawPrivKey).toString("hex"));

  if (fullPubKey[0] === 0x03) {
    internalPrivKey = modN(CURVE_ORDER - rawPrivInt);
    console.log("Public key has odd Y - negating private key");
  } else {
    internalPrivKey = rawPrivInt;
  }

  // Step 2: Apply TapTweak (BIP340 tagged hash)
  const tweakValue = BigInt(
    "0x" + taggedHash("TapTweak", Buffer.from(internalKeyXOnly)).toString("hex"),
  );
  const tweakedPrivKey = modN(internalPrivKey + tweakValue);
  console.log("TapTweak applied");

  // Convert tweaked private key to bytes for signing
  const tweakedPrivBytes = Buffer.from(
    tweakedPrivKey.toString(16).padStart(64, "0"),
    "hex",
  );

  // Verify: schnorr.getPublicKey(tweakedPriv) should match the P2TR output key
  const derivedOutputKey = schnorr.getPublicKey(tweakedPrivBytes);
  const expectedOutputKey = p2tr.pubkey;
  if (expectedOutputKey) {
    const match = Buffer.from(derivedOutputKey).equals(expectedOutputKey);
    console.log(`Output key verification: ${match ? "PASS" : "FAIL"}`);
    if (!match) {
      console.log(
        `  Expected: ${Buffer.from(expectedOutputKey).toString("hex")}`,
      );
      console.log(`  Got:      ${Buffer.from(derivedOutputKey).toString("hex")}`);
    }
  }

  // Sign the sighash with Schnorr
  const signature = schnorr.sign(sighash, tweakedPrivBytes);
  const signatureBuf = Buffer.from(signature);
  console.log(
    `Signature: ${signatureBuf.toString("hex")} (${signatureBuf.length} bytes)`,
  );

  // Verify the signature locally before broadcasting
  const outputKeyForVerify = expectedOutputKey || derivedOutputKey;
  const isValid = schnorr.verify(signature, sighash, outputKeyForVerify);
  console.log(`Signature verification: ${isValid ? "PASS" : "FAIL"}`);

  if (!isValid) {
    throw new Error("Signature verification failed - aborting broadcast");
  }

  // Add witness to the transaction
  unsignedTx.setWitness(0, [signatureBuf]);

  const signedTxHex = unsignedTx.toHex();
  const signedTxid = unsignedTx.getId();
  console.log(`\nSigned TX (${signedTxHex.length} chars)`);
  console.log(`TXID: ${signedTxid}`);

  // Broadcast
  console.log("\nBroadcasting...");
  const response = await fetch(`${MEMPOOL_API}/tx`, {
    method: "POST",
    body: signedTxHex,
  });

  if (response.ok) {
    const txid = await response.text();
    console.log(`\n=== BROADCAST SUCCESS ===`);
    console.log(`TXID: ${txid}`);
    console.log(`Explorer: https://mempool.space/testnet4/tx/${txid}`);

    const genesisUtxoId = `${txid}:0`;
    const appId = createHash("sha256").update(genesisUtxoId).digest("hex");
    console.log(`\nNFT DEPLOYMENT INFO:`);
    console.log(`App ID: ${appId}`);
    console.log(
      `App VK: d5178236bca7ec19e2d1f961ddf698eefcdd69adb504a081afb34bded7b9094e`,
    );
    console.log(`Genesis UTXO: ${genesisUtxoId}`);
  } else {
    const error = await response.text();
    console.error(`\nBroadcast failed: ${response.status} ${error}`);
  }
}

main().catch((e) => {
  console.error("Fatal:", e.message);
  process.exit(1);
});