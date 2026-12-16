// Milestone 1.1 evidence run on Stellar TESTNET against a running Genghis order system (Sparrow).
//
// For each case it asks the order system for the order's Stellar payment request
// (POST /payments/:uuid/stellar), pays it (or deliberately mis-pays it) from a buyer
// test account, then reads the order's Stellar state back (GET /payments/:uuid/stellar).
//
//   A  USDC, valid memo, exact amount             -> paid
//   B  USDC, no memo                               -> held, not delivered
//   C  USDC, unknown memo                          -> held, not delivered
//   D  XLM sent directly with the order's memo     -> refund due, order not paid
//   E  USDC, valid memo, insufficient amount       -> held, order stays open (payment seen)
//   F  path payment XLM -> exact USDC, valid memo  -> paid
//
// Env: SPARROW_URL, ORDERS (comma-separated order uuids for A,D,E,F),
//      GENGHIS_STELLAR_KEYFILE (buyer secrets, outside the repo). Prints JSON with every hash.
import fs from "node:fs";
import { Asset, BASE_FEE, Horizon, Keypair, Memo, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

const server = new Horizon.Server("https://horizon-testnet.stellar.org");
const sparrow = (process.env.SPARROW_URL ?? "").replace(/\/+$/, "");
const [orderA, orderD, orderE, orderF] = (process.env.ORDERS ?? "").split(",").map((s) => s.trim());
if (!sparrow || !orderF) throw new Error("Set SPARROW_URL and ORDERS=<A>,<D>,<E>,<F>");
const keys = JSON.parse(fs.readFileSync(process.env.GENGHIS_STELLAR_KEYFILE, "utf8"));
const buyer = Keypair.fromSecret(keys.buyer_usdc.secret);

async function api(method, path) {
  const r = await fetch(`${sparrow}${path}`, { method, headers: { accept: "application/json" } });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(body)}`);
  return body;
}

async function pay({ destination, op, memo, maxTime }) {
  const acc = await server.loadAccount(buyer.publicKey());
  const b = new TransactionBuilder(acc, {
    fee: String(Number(BASE_FEE) * 10),
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: maxTime ?? Math.floor(Date.now() / 1000) + 300 },
  }).addOperation(op);
  if (memo) b.addMemo(Memo.text(memo));
  const tx = b.build();
  tx.sign(buyer);
  return (await server.submitTransaction(tx)).hash;
}

const usdc = (req) => new Asset("USDC", req.asset.issuer);
const results = [];

async function run(id, expect, orderUuid, build) {
  const req = orderUuid ? await api("POST", `/payments/${orderUuid}/stellar`) : null;
  const hash = await build(req);
  results.push({ case: id, expect, order: orderUuid ?? null, memo_issued: req?.memo ?? null, amount_requested: req?.amount ?? null, tx_hash: hash });
  console.error(`${id}: ${hash}`);
}

const anyReq = await api("POST", `/payments/${orderA}/stellar`);

await run("A", "paid", orderA, (req) =>
  pay({ destination: req.destination, memo: req.memo, maxTime: req.time_bounds.max_time, op: Operation.payment({ destination: req.destination, asset: usdc(req), amount: req.amount }) }));
await run("B", "held: no memo", null, () =>
  pay({ op: Operation.payment({ destination: anyReq.destination, asset: usdc(anyReq), amount: "26.2100000" }) }));
await run("C", "held: unknown memo", null, () =>
  pay({ memo: "GX000000001", op: Operation.payment({ destination: anyReq.destination, asset: usdc(anyReq), amount: "26.2100000" }) }));
await run("D", "refund due: XLM sent directly", orderD, (req) =>
  pay({ memo: req.memo, maxTime: req.time_bounds.max_time, op: Operation.payment({ destination: req.destination, asset: Asset.native(), amount: "60" }) }));
await run("E", "held: insufficient amount", orderE, (req) => {
  const short = (Number(req.amount) - 1).toFixed(7);
  return pay({ memo: req.memo, maxTime: req.time_bounds.max_time, op: Operation.payment({ destination: req.destination, asset: usdc(req), amount: short }) });
});
await run("F", "paid (path payment from XLM)", orderF, (req) =>
  pay({ memo: req.memo, maxTime: req.time_bounds.max_time, op: Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "200", destination: req.destination, destAsset: usdc(req), destAmount: req.amount, path: [] }) }));

// Let the listener pick everything up, then read each order back.
const deadline = Date.now() + 120_000;
for (const r of results.filter((x) => x.order)) {
  for (;;) {
    const s = await api("GET", `/payments/${r.order}/stellar`);
    r.state = s.state;
    r.payments = s.payments;
    const seen = s.payments.some((p) => p.tx_hash === r.tx_hash);
    if (seen || Date.now() > deadline) break;
    await new Promise((ok) => setTimeout(ok, 5000));
  }
}
console.log(JSON.stringify({ network: "testnet", settlement_account: anyReq.destination, ran_at: new Date().toISOString(), results }, null, 2));
