import { evaluatePayment, lookupKeyFor, OrderPaymentView } from './match';
import { USDC_ISSUER } from './networks';
import { cleanMemo, fromHorizonRecord, ObservedPayment } from './observed-payment';

/**
 * Failure-path suite of milestone 1.1: only a USDC payment with the order's
 * memo, Circle's issuer and at least the requested amount, before expiry, is
 * attributed. Everything else is held or refunded, never delivered.
 */
const GENGHIS = 'GD43FU7OFLPKNRMACTYZ7Z7UTY5V3VVF5Q7FBDMUNPMLRT5QOZ6YW5MO';
const BUYER = 'GD2XBK2DOWZWLWVFHAMQP7GIMCS3BCMUO2VY25SBGOWGV6DMT4G3RW6P';
const FAKE_ISSUER = 'GCT77ZRJPVPCIUCH74YTPYUZ2TW32MXG7ARQGZG2NSAQ6Z3Z6VU3Q5SA';
const NOW = new Date('2026-12-20T10:00:00Z');

const order = (o: Partial<OrderPaymentView> = {}): OrderPaymentView => ({
  memo: 'GX000000042',
  assetCode: 'USDC',
  assetIssuer: USDC_ISSUER.testnet,
  amountStroops: BigInt(262100000), // 26.21 USDC
  expiresAt: new Date('2026-12-20T10:15:00Z'),
  state: 'awaiting_payment',
  ...o,
});

const pay = (p: Partial<ObservedPayment> = {}): ObservedPayment => ({
  operationId: '1',
  txHash: 'a'.repeat(64),
  successful: true,
  type: 'payment',
  from: BUYER,
  to: GENGHIS,
  assetType: 'credit_alphanum4',
  assetCode: 'USDC',
  assetIssuer: USDC_ISSUER.testnet,
  amount: '26.2100000',
  memoType: 'text',
  memo: 'GX000000042',
  createdAt: '2026-12-20T10:01:00Z',
  ...p,
});

const run = (p: ObservedPayment, o: OrderPaymentView | null = order(), now = NOW) =>
  evaluatePayment({ payment: p, order: o, settlementAccount: GENGHIS, now });

describe('reconciliation: the one case that is delivered', () => {
  it('USDC, valid memo, Circle issuer, exact amount, before expiry -> attribute', () => {
    expect(run(pay())).toEqual({ decision: 'attribute', reason: 'exact', receivedStroops: BigInt(262100000) });
  });
  it('a path payment that delivers the exact USDC is the same as a payment', () => {
    expect(run(pay({ type: 'path_payment_strict_receive' })).decision).toBe('attribute');
  });
  it('overpayment: delivered, the difference recorded for refund', () => {
    const r = run(pay({ amount: '30' }));
    expect(r).toMatchObject({ decision: 'attribute', reason: 'overpaid', refundStroops: BigInt(37900000) });
  });
  it('a payment while payment_seen (after an underpayment) still pays the order', () => {
    expect(run(pay(), order({ state: 'payment_seen' })).decision).toBe('attribute');
  });
});

describe('reconciliation: failure paths, never delivered', () => {
  it('no memo -> hold', () => {
    expect(run(pay({ memoType: 'none', memo: null }), null)).toMatchObject({ decision: 'hold', reason: 'no_memo' });
  });
  it('empty text memo -> hold', () => {
    expect(run(pay({ memo: '' }), null)).toMatchObject({ decision: 'hold', reason: 'no_memo' });
  });
  it('unknown memo -> hold', () => {
    expect(run(pay({ memo: 'GX999999999' }), null)).toMatchObject({ decision: 'hold', reason: 'unknown_memo' });
  });
  it('memo of another order -> hold', () => {
    expect(run(pay({ memo: 'GX000000043' }))).toMatchObject({ decision: 'hold', reason: 'unknown_memo' });
  });
  it('memo as hash or return instead of text -> hold', () => {
    expect(run(pay({ memoType: 'hash', memo: 'R0gwMDAwMDA0Mg==' }), null)).toMatchObject({ decision: 'hold', reason: 'memo_not_text' });
    expect(run(pay({ memoType: 'return', memo: 'R0gwMDAwMDA0Mg==' }), null)).toMatchObject({ decision: 'hold', reason: 'memo_not_text' });
  });
  it('a numeric memo (MEMO_ID) names the order with the same nine digits (1.3)', () => {
    expect(lookupKeyFor(pay({ memoType: 'id', memo: '42' }))).toEqual({ memo: 'GX000000042' });
    expect(run(pay({ memoType: 'id', memo: '42' })).decision).toBe('attribute');
    expect(run(pay({ memoType: 'id', memo: '43' }))).toMatchObject({ decision: 'hold', reason: 'unknown_memo' });
    expect(run(pay({ memoType: 'id', memo: '1000000000' }), null)).toMatchObject({ decision: 'hold', reason: 'unknown_memo' });
  });
  it('XLM sent directly with a valid memo -> refund due, order not paid', () => {
    const r = run(pay({ assetType: 'native', assetCode: null, assetIssuer: null, amount: '60' }));
    expect(r).toMatchObject({ decision: 'refund_due', reason: 'wrong_asset' });
  });
  it('XLM sent directly without memo -> hold', () => {
    expect(run(pay({ assetType: 'native', assetCode: null, assetIssuer: null, memoType: 'none', memo: null }), null).decision).toBe('hold');
  });
  it('a token called USDC from another issuer -> refund due', () => {
    expect(run(pay({ assetIssuer: FAKE_ISSUER }))).toMatchObject({ decision: 'refund_due', reason: 'wrong_issuer' });
  });
  it('another asset -> refund due', () => {
    expect(run(pay({ assetCode: 'EURC', assetIssuer: FAKE_ISSUER }))).toMatchObject({ decision: 'refund_due', reason: 'wrong_asset' });
  });
  it('insufficient amount before expiry -> hold, the order stays open', () => {
    expect(run(pay({ amount: '26.2099999' }))).toMatchObject({ decision: 'hold', reason: 'underpaid', receivedStroops: BigInt(262099999) });
  });
  it('insufficient amount seen after expiry -> refund due', () => {
    expect(run(pay({ amount: '10' }), order(), new Date('2026-12-20T10:20:00Z'))).toMatchObject({ decision: 'refund_due', reason: 'underpaid' });
  });
  it('one stroop short is short', () => {
    expect(run(pay({ amount: '26.2099999' })).decision).not.toBe('attribute');
  });
  it('payment landing after expiry (memo known) -> refund due', () => {
    expect(run(pay({ createdAt: '2026-12-20T10:15:01Z' }))).toMatchObject({ decision: 'refund_due', reason: 'after_expiry' });
  });
  it('second payment for an order already paid -> refund due', () => {
    expect(run(pay(), order({ state: 'paid' }))).toMatchObject({ decision: 'refund_due', reason: 'order_not_open' });
  });
  it('payment for an expired order -> refund due', () => {
    expect(run(pay(), order({ state: 'expired' }))).toMatchObject({ decision: 'refund_due', reason: 'order_not_open' });
  });
  it('failed transaction -> ignored, nothing moved', () => {
    expect(run(pay({ successful: false })).decision).toBe('ignore');
  });
  it('payment to another account -> ignored', () => {
    expect(run(pay({ to: BUYER })).decision).toBe('ignore');
  });
  it('unreadable amount -> hold', () => {
    expect(run(pay({ amount: '1e9' }))).toMatchObject({ decision: 'hold', reason: 'invalid_amount' });
  });
  it('memo right but expected hash differs -> hold', () => {
    expect(run(pay(), order({ expectedTxHash: 'b'.repeat(64) }))).toMatchObject({ decision: 'hold', reason: 'hash_mismatch' });
  });
});

describe('review fixes', () => {
  it('a contract (SAC) transfer to us follows the same rules (1.3): it names the order by its muxed id', () => {
    const contract = pay({ type: 'invoke_host_function', memoType: 'none', memo: null, muxedId: '42', source: 'rpc' });
    expect(lookupKeyFor(contract)).toEqual({ memo: 'GX000000042' });
    expect(run(contract)).toMatchObject({ decision: 'attribute', reason: 'exact' });
    expect(run({ ...contract, muxedId: null }, null)).toMatchObject({ decision: 'hold', reason: 'no_memo' });
    expect(run({ ...contract, amount: '26.2099999' })).toMatchObject({ decision: 'hold', reason: 'underpaid' });
  });
  it('a payment naming two orders (text memo A, muxed id or memo id B) is held, never credited to either', () => {
    const twoOrders = pay({ memo: 'GX000000042', muxedId: '7' });
    expect(lookupKeyFor(twoOrders)).toEqual({ txHash: twoOrders.txHash });
    expect(run(twoOrders)).toMatchObject({ decision: 'hold', reason: 'conflicting_reference' });
    expect(run(pay({ memoType: 'id', memo: '42', muxedId: '7' }))).toMatchObject({ decision: 'hold', reason: 'conflicting_reference' });
    // The same order named twice is one reference.
    expect(run(pay({ memo: 'GX000000042', muxedId: '42' }))).toMatchObject({ decision: 'attribute', reason: 'exact' });
  });
  it('an operation type that cannot credit USDC is held', () => {
    expect(run(pay({ type: 'set_options' }))).toMatchObject({ decision: 'hold', reason: 'unsupported_operation' });
  });
});

describe('expected-hash paths (x402, Near Intents)', () => {
  it('ties by hash with no memo', () => {
    const p = pay({ memoType: 'none', memo: null });
    expect(lookupKeyFor(p)).toEqual({ txHash: p.txHash });
    expect(run(p, order({ expectedTxHash: p.txHash })).decision).toBe('attribute');
  });
  it('a memo-shaped memo is looked up by memo', () => {
    expect(lookupKeyFor(pay())).toEqual({ memo: 'GX000000042' });
    expect(lookupKeyFor(pay({ memo: 'hello' }))).toEqual({ txHash: 'a'.repeat(64) });
  });
});

describe('Horizon records', () => {
  const base = {
    id: '123',
    transaction_successful: true,
    created_at: '2026-12-20T10:01:00Z',
    transaction_hash: 'c'.repeat(64),
    transaction: { memo_type: 'text', memo: 'GX000000042', hash: 'c'.repeat(64) },
  };
  it('reads a USDC payment', () => {
    const p = fromHorizonRecord(
      { ...base, type: 'payment', from: BUYER, to: GENGHIS, asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER.testnet, amount: '26.2100000' },
      GENGHIS,
    );
    expect(p).toMatchObject({ operationId: '123', memo: 'GX000000042', memoType: 'text', amount: '26.2100000', assetCode: 'USDC' });
    expect(run(p).decision).toBe('attribute');
  });
  it('reads the destination side of a path payment', () => {
    const p = fromHorizonRecord(
      { ...base, type: 'path_payment_strict_receive', from: BUYER, to: GENGHIS, asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER.testnet, amount: '26.2100000', source_asset_type: 'native', source_amount: '61.0' },
      GENGHIS,
    );
    expect(p.amount).toBe('26.2100000');
    expect(p.assetCode).toBe('USDC');
  });
  it('reads a native payment as XLM, memo none', () => {
    const p = fromHorizonRecord(
      { ...base, transaction: { memo_type: 'none' }, type: 'payment', from: BUYER, to: GENGHIS, asset_type: 'native', amount: '50.0000000' },
      GENGHIS,
    );
    expect(p).toMatchObject({ assetType: 'native', assetCode: null, memo: null, memoType: 'none' });
    expect(run(p, null).decision).toBe('hold');
  });
  it('ignores our own outgoing payments and non-payments', () => {
    expect(fromHorizonRecord({ ...base, type: 'payment', from: GENGHIS, to: BUYER, asset_type: 'native', amount: '1' }, GENGHIS)).toBeNull();
    expect(fromHorizonRecord({ ...base, type: 'change_trust' }, GENGHIS)).toBeNull();
    expect(fromHorizonRecord({ ...base, type: 'create_account', account: GENGHIS, funder: BUYER, starting_balance: '10000' }, GENGHIS)).toBeNull();
  });
  it('a record without transaction_successful counts as failed (fail closed)', () => {
    const { transaction_successful, ...noFlag } = base as any;
    const p = fromHorizonRecord({ ...noFlag, type: 'payment', from: BUYER, to: GENGHIS, asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER.testnet, amount: '26.2100000' }, GENGHIS);
    expect(p.successful).toBe(false);
    expect(run(p).decision).toBe('ignore');
  });
  it('control characters are stripped from a memo, so a NUL cannot reach the database', () => {
    const p = fromHorizonRecord({ ...base, transaction: { memo_type: 'text', memo: 'GX0000\u000000042' }, type: 'payment', from: BUYER, to: GENGHIS, asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER.testnet, amount: '1' }, GENGHIS);
    expect(p.memo).toBe('GX000000042');
    expect(cleanMemo('x'.repeat(100))).toHaveLength(64);
  });
  it('leaves contract transfers to the RPC source (1.3): Horizon records none of them', () => {
    const p = fromHorizonRecord(
      { ...base, type: 'invoke_host_function', source_account: BUYER, asset_balance_changes: [{ type: 'transfer', from: BUYER, to: GENGHIS, amount: '26.2100000', asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER.testnet }] },
      GENGHIS,
    );
    expect(p).toBeNull();
  });
  it('reads the muxed id of a payment to an M... address', () => {
    const p = fromHorizonRecord({ ...base, type: 'payment', from: BUYER, to: GENGHIS, to_muxed_id: '42', asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER.testnet, amount: '26.21', transaction: { memo_type: 'none' } }, GENGHIS);
    expect(p).toMatchObject({ muxedId: '42', memoType: 'none' });
    expect(run(p).decision).toBe('attribute');
  });
  it('a record without a transaction hash or ledger time cannot be stored: it throws (the listener holds it)', () => {
    const ok = { ...base, type: 'payment', from: BUYER, to: GENGHIS, asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER.testnet, amount: '1' };
    expect(() => fromHorizonRecord({ ...ok, transaction_hash: undefined, transaction: {} }, GENGHIS)).toThrow(/hash/);
    expect(() => fromHorizonRecord({ ...ok, created_at: 'not a date' }, GENGHIS)).toThrow(/ledger time/);
  });
  it('an account merge into us is XLM of no attributable amount', () => {
    const p = fromHorizonRecord({ ...base, type: 'account_merge', account: BUYER, into: GENGHIS }, GENGHIS);
    expect(p).toMatchObject({ assetType: 'native', amount: '0' });
    expect(run(p).decision).toBe('refund_due');
  });
});
