// Creates the Genghis settlement account on Stellar TESTNET, its USDC trustline and its signers,
// plus two buyer accounts used to produce the milestone 1.1 evidence.
//
// Secrets never enter this repository: they are written to the file named by GENGHIS_STELLAR_KEYFILE
// (mode 600, outside the repo). Only public keys and transaction hashes are printed.
//
// Signer layout (thresholds low 1 / medium 2 / high 3):
//   master key        weight 3  -> can change signers; kept offline, never on a server
//   outgoing signer   weight 2  -> can send a payment (medium), cannot change signers or thresholds (high)
//   payment listener  no key    -> reads Horizon / RPC only
//
// Usage: GENGHIS_STELLAR_KEYFILE=/path/outside/repo.json node scripts/setup-testnet-account.mjs
import fs from "node:fs";
import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import path from "node:path";

const USDC_TESTNET_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const HORIZON = "https://horizon-testnet.stellar.org";
const server = new Horizon.Server(HORIZON);
const USDC = new Asset("USDC", USDC_TESTNET_ISSUER);
const keyfile = process.env.GENGHIS_STELLAR_KEYFILE;
if (!keyfile) throw new Error("Set GENGHIS_STELLAR_KEYFILE to a path outside the repository");
if (path.resolve(keyfile).startsWith(path.resolve(new URL("..", import.meta.url).pathname))) {
  throw new Error("The key file must live outside this repository");
}

function loadOrCreate() {
  if (fs.existsSync(keyfile)) return JSON.parse(fs.readFileSync(keyfile, "utf8"));
  const mk = () => {
    const k = Keypair.random();
    return { public: k.publicKey(), secret: k.secret() };
  };
  const keys = {
    network: "testnet",
    created: new Date().toISOString(),
    settlement_master: mk(),
    outgoing_signer: mk(),
    buyer_usdc: mk(),
    buyer_xlm: mk(),
  };
  fs.writeFileSync(keyfile, JSON.stringify(keys, null, 2), { mode: 0o600 });
  return keys;
}

async function exists(pub) {
  try {
    return await server.loadAccount(pub);
  } catch (e) {
    if (e?.response?.status === 404) return null;
    throw e;
  }
}

async function fund(pub) {
  if (await exists(pub)) return;
  const r = await fetch(`https://friendbot.stellar.org?addr=${pub}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
}

async function submit(secret, ops) {
  const kp = Keypair.fromSecret(secret);
  const acc = await server.loadAccount(kp.publicKey());
  const b = new TransactionBuilder(acc, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: Networks.TESTNET }).setTimeout(120);
  ops.forEach((op) => b.addOperation(op));
  const tx = b.build();
  tx.sign(kp);
  const res = await server.submitTransaction(tx);
  return res.hash;
}

function hasTrust(acc) {
  return acc.balances.some((b) => b.asset_code === "USDC" && b.asset_issuer === USDC_TESTNET_ISSUER);
}

function usdcBalance(acc) {
  const b = acc.balances.find((x) => x.asset_code === "USDC" && x.asset_issuer === USDC_TESTNET_ISSUER);
  return b ? Number(b.balance) : 0;
}

const keys = loadOrCreate();
const out = { network: "testnet", horizon: HORIZON, usdc_issuer: USDC_TESTNET_ISSUER, transactions: {} };

for (const role of ["settlement_master", "buyer_usdc", "buyer_xlm"]) await fund(keys[role].public);

// Settlement account: trustline, then signers and thresholds in one transaction.
let acc = await exists(keys.settlement_master.public);
if (!hasTrust(acc)) out.transactions.settlement_trustline = await submit(keys.settlement_master.secret, [Operation.changeTrust({ asset: USDC })]);
acc = await exists(keys.settlement_master.public);
if (!acc.signers.some((s) => s.key === keys.outgoing_signer.public)) {
  out.transactions.settlement_signers = await submit(keys.settlement_master.secret, [
    Operation.setOptions({ signer: { ed25519PublicKey: keys.outgoing_signer.public, weight: 2 } }),
    Operation.setOptions({ masterWeight: 3, lowThreshold: 1, medThreshold: 2, highThreshold: 3 }),
  ]);
}

// Buyer with USDC: trustline, then buy 300 USDC on the testnet DEX with a path payment to itself.
acc = await exists(keys.buyer_usdc.public);
if (!hasTrust(acc)) out.transactions.buyer_usdc_trustline = await submit(keys.buyer_usdc.secret, [Operation.changeTrust({ asset: USDC })]);
acc = await exists(keys.buyer_usdc.public);
if (usdcBalance(acc) < 100) {
  out.transactions.buyer_usdc_funding = await submit(keys.buyer_usdc.secret, [
    Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: "500",
      destination: keys.buyer_usdc.public,
      destAsset: USDC,
      destAmount: "300",
      path: [],
    }),
  ]);
}

const settlement = await exists(keys.settlement_master.public);
out.settlement_account = keys.settlement_master.public;
out.outgoing_signer = keys.outgoing_signer.public;
out.buyer_usdc = keys.buyer_usdc.public;
out.buyer_xlm = keys.buyer_xlm.public;
out.signers = settlement.signers.map((s) => ({ key: s.key, weight: s.weight }));
out.thresholds = settlement.thresholds;
out.balances = settlement.balances.map((b) => ({ asset: b.asset_type === "native" ? "XLM" : `${b.asset_code}:${b.asset_issuer}`, balance: b.balance }));
console.log(JSON.stringify(out, null, 2));
