#!/usr/bin/env node
// Reference client of the Genghis Purchase API v1 (openapi/purchase-api-v1.yaml).
//
//   GENGHIS_API_URL=https://<host>/purchase/v1 \
//   GENGHIS_API_KEY_FILE=/path/key.txt \
//   PAYER_SECRET_FILE=/path/payer.json  PAYER_SECRET_FIELD=buyer_usdc \
//   node client/reference-client.mjs buy <product_id> [--contract | --direct] [--out result.json]
//
// buy: creates an order for the payer's account, signs the unsigned transaction
// Genghis returns, submits it, and prints the outcome: the code is returned in
// the submit response (or read once with /code), and a second read without
// the submit's Idempotency-Key gives 410.
// With --contract the order is paid instead by a Stellar Asset Contract
// `transfer` to the order's muxed address (no memo, as contract calls allow
// none): the code is then read once Genghis's listener has seen the transfer.
//
// With --direct the payer sends the signed transaction to Horizon itself (as a
// wallet would) instead of through /submit; the code is then read once
// Genghis's listener has seen the payment. Reads retry while the API is
// unreachable (a restart).
//
// The key and the payer secret are read from files and never printed. The code
// is printed masked (last 4 characters); --out writes the full run, codes
// masked, for evidence.
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  Horizon,
  Address,
  Asset,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc as StellarRpc,
} from '@stellar/stellar-sdk';

const API = (process.env.GENGHIS_API_URL ?? '').replace(/\/+$/, '');
const HORIZON_URL = process.env.STELLAR_HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
const RPC_URL = process.env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const readSecret = (file, field) => {
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!field) return raw;
  const v = JSON.parse(raw)[field];
  return typeof v === 'string' ? v : v.secret;
};
const mask = (code) => (code.length <= 4 ? '****' : `${'*'.repeat(Math.min(12, code.length - 4))}${code.slice(-4)}`);

async function call(method, path, body, headers = {}, retryUnreachable = false) {
  const key = readSecret(process.env.GENGHIS_API_KEY_FILE);
  let r;
  for (let i = 0; ; i++) {
    try {
      r = await fetch(`${API}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!retryUnreachable || r.status < 500 || i >= 60) break;
    } catch (e) {
      if (!retryUnreachable || i >= 60) throw e;
    }
    await new Promise((res) => setTimeout(res, 5000));
  }
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: r.status, body: json };
}

function maskCodes(body) {
  if (!body?.codes) return body;
  return { ...body, codes: body.codes.map((l) => ({ ...l, codes: l.codes.map(mask) })) };
}

async function payByContract(payer, created) {
  const p = created.payment;
  const server = new StellarRpc.Server(RPC_URL);
  const contractId = new Asset(p.asset.code, p.asset.issuer).contractId(p.network_passphrase);
  const account = await server.getAccount(payer.publicKey());
  let tx = new TransactionBuilder(account, { fee: '100000', networkPassphrase: p.network_passphrase })
    .addOperation(
      new Contract(contractId).call(
        'transfer',
        new Address(payer.publicKey()).toScVal(),
        Address.fromString(p.destination_muxed).toScVal(),
        nativeToScVal(BigInt(p.amount_stroops), { type: 'i128' }),
      ),
    )
    .setTimeout(120)
    .build();
  tx = await server.prepareTransaction(tx);
  tx.sign(payer);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') throw new Error(`contract transfer refused: ${sent.status}`);
  for (let i = 0; i < 30; i++) {
    const got = await server.getTransaction(sent.hash);
    if (got.status === 'SUCCESS') return { hash: sent.hash, ledger: got.ledger };
    if (got.status === 'FAILED') throw new Error(`contract transfer failed: ${sent.hash}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`contract transfer not confirmed: ${sent.hash}`);
}

async function buy(productId, opts) {
  const payer = Keypair.fromSecret(readSecret(process.env.PAYER_SECRET_FILE, process.env.PAYER_SECRET_FIELD));
  const run = { started_at: new Date().toISOString(), api: API, payer: payer.publicKey(), mode: opts.contract ? 'contract_transfer' : opts.direct ? 'paid_directly' : 'signed_xdr', steps: [] };
  const step = (name, r) => {
    run.steps.push({ step: name, http: r.status, body: maskCodes(r.body), at: new Date().toISOString() });
    console.log(`${name}: HTTP ${r.status}`, JSON.stringify(maskCodes(r.body)).slice(0, 400));
    return r;
  };

  const idem = `ref-${crypto.randomUUID()}`;
  const created = step('create', await call('POST', '/orders', { product_id: Number(productId), quantity: 1, payer: opts.contract ? undefined : payer.publicKey() }, { 'idempotency-key': idem }));
  if (opts.pauseFile) {
    // Wait for a go signal (a file) before paying: used to pay while the order system restarts.
    console.log(`order created; waiting for ${opts.pauseFile} before paying`);
    while (!fs.existsSync(opts.pauseFile)) await new Promise((r) => setTimeout(r, 1000));
  }
  if (created.status !== 201) throw new Error('create failed');
  const order = created.body;
  run.order_id = order.order_id;
  run.memo = order.payment.memo;
  run.amount = order.payment.amount;

  let codeRead = null;
  if (opts.contract) {
    const t0 = Date.now();
    const paid = await payByContract(payer, order);
    run.tx_hash = paid.hash;
    console.log(`contract transfer ${paid.hash} in ledger ${paid.ledger}`);
    for (let i = 0; i < 12 && !codeRead; i++) {
      const r = step('code', await call('POST', `/orders/${order.order_id}/code?wait=25`));
      if (r.status === 200) codeRead = r;
    }
    run.seconds_to_code = Math.round((Date.now() - t0) / 1000);
  } else if (opts.direct) {
    const tx = TransactionBuilder.fromXDR(order.transaction.unsigned_xdr, order.transaction.network_passphrase);
    if (Buffer.from(tx.hash()).toString('hex') !== order.transaction.hash) throw new Error('transaction hash does not match: refusing to sign');
    tx.sign(payer);
    const t0 = Date.now();
    const sent = await new Horizon.Server(HORIZON_URL).submitTransaction(tx);
    run.tx_hash = sent.hash;
    console.log(`paid directly on Horizon: ${sent.hash} in ledger ${sent.ledger}`);
    for (let i = 0; i < 12 && !codeRead; i++) {
      const r = step('code', await call('POST', `/orders/${order.order_id}/code?wait=25`, undefined, {}, true));
      if (r.status === 200) codeRead = r;
    }
    run.seconds_to_code = Math.round((Date.now() - t0) / 1000);
  } else {
    const tx = TransactionBuilder.fromXDR(order.transaction.unsigned_xdr, order.transaction.network_passphrase);
    if (Buffer.from(tx.hash()).toString('hex') !== order.transaction.hash) throw new Error('transaction hash does not match: refusing to sign');
    tx.sign(payer);
    const t0 = Date.now();
    // An Idempotency-Key on submit (required): if this answer is lost, /code
    // with the same key returns the codes again within 15 minutes.
    const readKey = `${idem}-submit`;
    const sub = step('submit', await call('POST', `/orders/${order.order_id}/submit`, { signed_xdr: tx.toXDR() }, { 'idempotency-key': readKey }));
    run.tx_hash = sub.body.tx_hash;
    run.seconds_submit_to_response = Math.round((Date.now() - t0) / 100) / 10;
    if (sub.status === 200) codeRead = sub;
    for (let i = 0; i < 6 && !codeRead; i++) {
      const r = step('code', await call('POST', `/orders/${order.order_id}/code?wait=25`));
      if (r.status === 200) codeRead = r;
    }
  }
  if (!codeRead) throw new Error('no code');
  run.code_in_submit_response = codeRead.body.tx_hash !== undefined;
  const again = step('code again', await call('POST', `/orders/${order.order_id}/code`));
  run.second_read_http = again.status;
  step('order', await call('GET', `/orders/${order.order_id}`));
  run.finished_at = new Date().toISOString();
  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(run, null, 2) + '\n');
  if (again.status !== 410) throw new Error('second read was not 410');
  console.log(`OK: order ${order.order_id}, tx ${run.tx_hash}, code read once, second read 410`);
}

const [cmd, arg, ...rest] = process.argv.slice(2);
const out = rest.includes('--out') ? rest[rest.indexOf('--out') + 1] : null;
if (cmd !== 'buy' || !arg || !API) {
  console.error('usage: GENGHIS_API_URL=... GENGHIS_API_KEY_FILE=... PAYER_SECRET_FILE=... node client/reference-client.mjs buy <product_id> [--contract | --direct] [--pause-file f] [--out file]');
  process.exit(2);
}
buy(arg, { contract: rest.includes('--contract'), direct: rest.includes('--direct'), pauseFile: rest.includes('--pause-file') ? rest[rest.indexOf('--pause-file') + 1] : null, out }).catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
