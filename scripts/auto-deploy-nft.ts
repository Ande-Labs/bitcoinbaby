#!/usr/bin/env npx tsx
/**
 * Auto-Deploy: Wait for funds, then deploy NFT
 *
 * Monitors the deployer wallet for incoming testnet4 funds.
 * Once funded (>= 10,000 sats), automatically runs the NFT deployment.
 *
 * Usage:
 *   npx tsx scripts/auto-deploy-nft.ts
 *
 * Or fund the wallet first, then run:
 *   npx tsx scripts/auto-deploy-nft.ts --skip-wait
 */

import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

const DEPLOYER_ADDRESS =
  "tb1px6nqp9js59tynd3pnk80su59maz24grp3yvq28uu92t22g70fqfs0pn448";
const MEMPOOL_API = "https://mempool.space/testnet4/api";
const MIN_BALANCE = 10_000;
const POLL_INTERVAL = 30_000; // 30 seconds
const NFT_APP_VK =
  "04aab369e6cd3210fde734b175e09c599229548eda5c5b283c18630782583a61";
const WASM_PATH =
  "./packages/bitcoin/contracts/genesis-babies/target/wasm32-wasip1/release/genesis-babies.wasm";
const PROVER_URL =
  process.env.PROVER_URL || "https://v11.charms.dev/spells/prove";

async function checkBalance(): Promise<number> {
  const res = await fetch(
    `${MEMPOOL_API}/address/${DEPLOYER_ADDRESS}`,
  );
  const data = await res.json();
  return data.chain_stats.funded_txo_sum;
}

async function getUTXOs(): Promise<
  { txid: string; vout: number; value: number; status: { confirmed: boolean } }[]
> {
  const res = await fetch(
    `${MEMPOOL_API}/address/${DEPLOYER_ADDRESS}/utxo`,
  );
  return res.json();
}

async function getTxHex(txid: string): Promise<string> {
  const res = await fetch(`${MEMPOOL_API}/tx/${txid}/hex`);
  return res.text();
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2)
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function deployNFT(): Promise<void> {
  console.log("\n==========================================");
  console.log("  GENESIS BABIES NFT DEPLOYMENT (V11)");
  console.log("==========================================");
  console.log(`  Deployer: ${DEPLOYER_ADDRESS}`);
  console.log(`  App VK: ${NFT_APP_VK}`);
  console.log(`  Prover: ${PROVER_URL}`);

  // Check WASM
  const wasmPath = path.resolve(process.cwd(), WASM_PATH);
  if (!fs.existsSync(wasmPath)) {
    console.error("\n[ERROR] WASM binary not found!");
    console.log(
      "  Build: cd packages/bitcoin/contracts/genesis-babies && charms app build",
    );
    process.exit(1);
  }
  console.log(`  WASM: ${fs.statSync(wasmPath).size} bytes`);

  // Get UTXOs
  const utxos = await getUTXOs();
  const validUtxos = utxos.filter((u) => u.value >= 7000 && u.status.confirmed);
  if (validUtxos.length === 0) {
    console.error("\n[ERROR] No confirmed UTXOs >= 7000 sats");
    process.exit(1);
  }

  const inputUtxo = validUtxos[0];
  const genesisUtxoId = `${inputUtxo.txid}:${inputUtxo.vout}`;
  const expectedAppId = createHash("sha256")
    .update(genesisUtxoId)
    .digest("hex");

  console.log(`  Using UTXO: ${genesisUtxoId} (${inputUtxo.value} sats)`);
  console.log(`  Expected App ID: ${expectedAppId}`);

  // Get prev tx
  const prevTxHex = await getTxHex(inputUtxo.txid);

  // Load WASM
  const wasmBinary = fs.readFileSync(wasmPath);
  const wasmHex = Buffer.from(wasmBinary).toString("hex");

  // Build spell
  const appKey = `n/${expectedAppId}/${NFT_APP_VK}`;
  const spell = {
    version: 11,
    tx: {
      ins: [`${inputUtxo.txid}:${inputUtxo.vout}`],
      outs: [{ "0": {} }],
      coins: [
        {
          amount: 546,
          dest: bytesToHex(
            new Uint8Array(
              Array.from(
                "76a9140000000000000000000000000000000000000088ac"
                  .match(/.{2}/g)!
                  .map((b) => parseInt(b, 16)),
              ),
            ),
          ),
        },
      ],
    },
    app_public_inputs: { [appKey]: null },
  };

  // Encode to CBOR (simplified)
  const cbor = await import("cbor2");
  const spellHex = bytesToHex(new Uint8Array(cbor.encode(spell)));

  const payload = {
    spell: spellHex,
    app_private_inputs: { [appKey]: bytesToHex(new Uint8Array(cbor.encode({}))) },
    binaries: { [NFT_APP_VK]: wasmHex },
    change_address: DEPLOYER_ADDRESS,
    fee_rate: 2.0,
    chain: "bitcoin",
    prev_txs: [{ bitcoin: prevTxHex }],
  };

  console.log("\n[PROVER] Submitting to V11...");
  const response = await fetch(PROVER_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error(`\n[ERROR] Prover ${response.status}: ${errorText}`);

    // Fallback: try direct deployment using the deploy script
    console.log("\n[FALLBACK] Use the manual deploy script instead:");
    console.log(
      "  MNEMONIC='...' PROVER_URL='http://localhost:17784/spells/prove' npx tsx scripts/deploy-nft-standalone.ts",
    );
    process.exit(1);
  }

  const result = await response.json();

  if (result.commitTx || result.spellTx) {
    console.log("\n[SUCCESS] Prover returned transactions!");
    console.log(
      `  Commit TX: ${(result.commitTx || "").substring(0, 40)}...`,
    );
    console.log(
      `  Spell TX: ${(result.spellTx || "").substring(0, 40)}...`,
    );

    // Try broadcasting
    try {
      if (result.commitTx) {
        const commitRes = await fetch(`${MEMPOOL_API}/tx`, {
          method: "POST",
          body: result.commitTx,
        });
        if (commitRes.ok) {
          const commitTxid = await commitRes.text();
          console.log(`  Commit broadcast: ${commitTxid}`);
        }
      }

      if (result.spellTx) {
        const spellRes = await fetch(`${MEMPOOL_API}/tx`, {
          method: "POST",
          body: result.spellTx,
        });
        if (spellRes.ok) {
          const spellTxid = await spellRes.text();
          console.log(`  Spell broadcast: ${spellTxid}`);
          console.log(
            `\n  Verify: https://mempool.space/testnet4/tx/${spellTxid}`,
          );
        }
      }
    } catch (broadcastError) {
      console.error("\n[BROADCAST] Failed:", broadcastError);
      console.log("\n[MANUAL] Broadcast these hex transactions:");
      console.log(`  Commit: ${(result.commitTx || "").substring(0, 80)}...`);
      console.log(`  Spell: ${(result.spellTx || "").substring(0, 80)}...`);
    }

    console.log("\n[DEPLOYMENT INFO]");
    console.log(`  NFT App ID: ${expectedAppId}`);
    console.log(`  NFT App VK: ${NFT_APP_VK}`);
    console.log(`  Genesis UTXO: ${genesisUtxoId}`);
    console.log("");
    console.log("  UPDATE THESE FILES:");
    console.log("    packages/bitcoin/src/config/testnet4.ts");
    console.log("    apps/workers/wrangler.toml");
    console.log("    packages/shared/src/config/environment.ts");
  } else if (Array.isArray(result)) {
    // Response format: [{ "bitcoin": "hex_tx" }]
    const txHex = result[0]?.bitcoin;
    if (txHex) {
      console.log("\n[SUCCESS] Got transaction from prover!");
      try {
        const broadcastRes = await fetch(`${MEMPOOL_API}/tx`, {
          method: "POST",
          body: txHex,
        });
        if (broadcastRes.ok) {
          const txid = await broadcastRes.text();
          console.log(`  Broadcast: ${txid}`);
          console.log(`  Verify: https://mempool.space/testnet4/tx/${txid}`);
        }
      } catch {
        console.log(`  TX hex: ${txHex.substring(0, 80)}...`);
      }
    }
  }
}

async function main(): Promise<void> {
  const skipWait = process.argv.includes("--skip-wait");

  if (skipWait) {
    console.log("[SKIP-WAIT] Checking balance and deploying...");
    const balance = await checkBalance();
    if (balance < MIN_BALANCE) {
      console.error(
        `[ERROR] Balance ${balance} sats < ${MIN_BALANCE} sats required`,
      );
      process.exit(1);
    }
    await deployNFT();
    return;
  }

  console.log("=========================================");
  console.log("  AUTO-DEPLOY: Waiting for testnet4 funds");
  console.log("=========================================");
  console.log(`  Address: ${DEPLOYER_ADDRESS}`);
  console.log(`  Required: >= ${MIN_BALANCE.toLocaleString()} sats`);
  console.log("");
  console.log("  FUND THIS WALLET:");
  console.log("  1. Visit: https://mempool.space/testnet4/faucet");
  console.log("  2. Or:    https://coinfaucet.eu/en/btc-testnet4/");
  console.log("  3. Or:    https://eternitybits.com/faucet/");
  console.log("");
  console.log("  Monitoring for funds every 30 seconds...");
  console.log("");

  while (true) {
    try {
      const balance = await checkBalance();
      process.stdout.write(
        `\r  [${new Date().toISOString().split("T")[1].split(".")[0]}] Balance: ${balance.toLocaleString()} sats / ${MIN_BALANCE.toLocaleString()} required   `,
      );

      if (balance >= MIN_BALANCE) {
        console.log(
          `\n\n[FUNDED] Wallet has ${balance.toLocaleString()} sats! Starting deployment...`,
        );
        await deployNFT();
        return;
      }
    } catch {
      process.stdout.write("\r  [ERROR] Could not check balance, retrying...  ");
    }

    await new Promise((r) => setTimeout(r, POLL_INTERVAL));
  }
}

main().catch((err) => {
  console.error("\n[FATAL]", err.message);
  process.exit(1);
});