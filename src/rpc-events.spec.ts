import { readFileSync } from 'fs';
import { join } from 'path';

import { evaluatePayment, lookupKeyFor } from './match';
import { USDC_ISSUER } from './networks';
import {
  cursorLedger,
  fromRpcTransferEvent,
  horizonOperationId,
  operationInfoAt,
  operationTypeAt,
  RpcSource,
  RpcEvent,
  sacContractId,
  transferToFilter,
} from './rpc-events';

/**
 * The second source (Stellar RPC getEvents on the USDC contract) read from real
 * testnet events of the Genghis settlement account, captured 17-12-2026.
 */
const fx = JSON.parse(readFileSync(join(__dirname, '__fixtures__', 'rpc-events.testnet.json'), 'utf8'));
const GENGHIS = 'GD43FU7OFLPKNRMACTYZ7Z7UTY5V3VVF5Q7FBDMUNPMLRT5QOZ6YW5MO';
const USDC_SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const ctx = (ev: RpcEvent, envelope: string) => ({
  account: GENGHIS,
  contractId: USDC_SAC,
  assetCode: 'USDC',
  assetIssuer: USDC_ISSUER.testnet,
  opType: operationTypeAt(envelope, Number(BigInt(ev.id.split('-')[0]) & BigInt(0xfff))),
});

describe('Stellar RPC source: USDC contract transfer events', () => {
  it('the USDC contract id is derived from Circle testnet USDC', () => {
    expect(sacContractId('USDC', USDC_ISSUER.testnet, 'testnet')).toBe(USDC_SAC);
    expect(transferToFilter(USDC_SAC, GENGHIS).contractIds).toEqual([USDC_SAC]);
  });

  it("an event's operation id is Horizon's operation id (TOID + 1), so both sources record one row", () => {
    // Horizon: payment 09fbb5e8 is operation 26974868520054785.
    expect(horizonOperationId(fx.classic_memo.id)).toBe('26974868520054785');
    expect(cursorLedger(fx.classic_memo.id)).toBe(6280576);
    expect(() => horizonOperationId('nonsense')).toThrow();
  });

  it('a classic USDC payment with a text memo: the memo arrives as to_muxed_id (string)', () => {
    const p = fromRpcTransferEvent(fx.classic_memo, ctx(fx.classic_memo, fx.classic_memo_envelope))!;
    expect(p).toMatchObject({
      operationId: '26974868520054785',
      type: 'payment',
      txHash: '09fbb5e8568b7b17f58b32a32def2a41b4da452e98af90196cc4c6c0290820fa',
      amount: '26.2100000',
      memoType: 'text',
      memo: 'GX829597808',
      assetCode: 'USDC',
      assetIssuer: USDC_ISSUER.testnet,
      source: 'rpc',
    });
    expect(lookupKeyFor(p)).toEqual({ memo: 'GX829597808' });
  });

  it('a classic payment without memo is a bare amount: held, never delivered', () => {
    const p = fromRpcTransferEvent(fx.classic_nomemo, ctx(fx.classic_nomemo, fx.classic_nomemo_envelope))!;
    expect(p).toMatchObject({ memoType: 'none', memo: null, muxedId: null, amount: '26.2100000' });
    const r = evaluatePayment({ payment: p, order: null, settlementAccount: GENGHIS, now: new Date() });
    expect(r).toMatchObject({ decision: 'hold', reason: 'no_memo' });
  });

  it('a path payment: the event carries what the account received', () => {
    const p = fromRpcTransferEvent(fx.path_payment, ctx(fx.path_payment, fx.path_payment_envelope))!;
    expect(p).toMatchObject({ type: 'path_payment_strict_receive', amount: '12.5000000', memo: 'GX467344974', operationId: '26974889994924033' });
  });

  it('a contract transfer (SAC `transfer` to the muxed address): named by its muxed id, its own operation id', () => {
    const ev = fx.contract_muxed;
    const p = fromRpcTransferEvent(ev, ctx(ev, fx.contract_muxed_envelope))!;
    expect(p).toMatchObject({
      type: 'invoke_host_function',
      operationId: '27056309689966593-0',
      memoType: 'none',
      muxedId: '2',
      amount: '0.0100000',
      txHash: '13d86d662b5a42a80aec223fef1bcdd307a1344ac6f2bd03ac9b2736f6f39718',
    });
    expect(lookupKeyFor(p)).toEqual({ memo: 'GX000000002' });
  });

  it('ignores events of another contract or another recipient', () => {
    const ev = fx.classic_memo;
    expect(fromRpcTransferEvent({ ...ev, contractId: 'C' + 'A'.repeat(55) }, ctx(ev, fx.classic_memo_envelope))).toBeNull();
    expect(fromRpcTransferEvent(ev, { ...ctx(ev, fx.classic_memo_envelope), account: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' })).toBeNull();
    expect(fromRpcTransferEvent(ev, { ...ctx(ev, fx.classic_memo_envelope), assetIssuer: 'GCT77ZRJPVPCIUCH74YTPYUZ2TW32MXG7ARQGZG2NSAQ6Z3Z6VU3Q5SA' })).toBeNull();
  });

  it('throws on an event it cannot store (the source holds it)', () => {
    const ev = fx.classic_memo;
    expect(() => fromRpcTransferEvent({ ...ev, txHash: 'x' }, ctx(ev, fx.classic_memo_envelope))).toThrow(/hash/);
    expect(() => fromRpcTransferEvent({ ...ev, value: 'AAAA' }, ctx(ev, fx.classic_memo_envelope))).toThrow();
  });

  it('reads the transaction memo, so a payment naming two orders is held by this source too', () => {
    const at = Number(BigInt(fx.classic_memo.id.split('-')[0]) & BigInt(0xfff));
    expect(operationInfoAt(fx.classic_memo_envelope, at)).toMatchObject({ type: 'payment', memoType: 'text', memo: 'GX829597808' });
    const muxedAt = Number(BigInt(fx.contract_muxed.id.split('-')[0]) & BigInt(0xfff));
    expect(operationInfoAt(fx.contract_muxed_envelope, muxedAt)).toMatchObject({ type: 'invoke_host_function', memoType: 'none', memo: null });
    // The contract transfer named order 2 by its muxed id; had its transaction a memo id 7, it names two orders.
    const p = fromRpcTransferEvent(fx.contract_muxed, { ...ctx(fx.contract_muxed, fx.contract_muxed_envelope), txMemo: { type: 'id', value: '7' } })!;
    expect(p).toMatchObject({ muxedId: '2', memoType: 'id', memo: '7' });
    expect(evaluatePayment({ payment: p, order: null, settlementAccount: GENGHIS, now: new Date(p.createdAt) })).toMatchObject({
      decision: 'hold',
      reason: 'conflicting_reference',
    });
  });

  it('an event whose transaction cannot be read stops the source, then is held after 3 runs and the source moves on', async () => {
    const held: string[] = [];
    const saved: string[] = [];
    const store: any = { cursor: async () => null, saveCursor: async (_n: string, _k: string, c: string) => void saved.push(c) };
    const reconciler: any = { holdInvalid: async (p: any) => (held.push(p.operationId), 'held'), process: async () => ({ decision: 'held' }) };
    const ev = fx.classic_memo;
    const rpc = async (method: string) => {
      if (method === 'getHealth') return { latestLedger: 6280600, oldestLedger: 6200000 };
      if (method === 'getLatestLedger') return { sequence: 6280600 };
      if (method === 'getTransaction') return { status: 'NOT_FOUND' };
      if (method === 'getEvents') return { events: [ev], cursor: '0026974868520054785-0000000003', latestLedger: 6280600 };
      throw new Error(method);
    };
    const src = new RpcSource(store, reconciler, { network: 'testnet', account: GENGHIS, assetCode: 'USDC', assetIssuer: USDC_ISSUER.testnet }, rpc as any);
    await expect(src.tick(1)).rejects.toThrow(/not readable/);
    await expect(src.tick(1)).rejects.toThrow(/not readable/);
    expect(held).toEqual([]);
    expect(saved).toEqual([]);
    await src.tick(1);
    expect(held).toHaveLength(1);
    expect(saved).toEqual(['0026974868520054785-0000000003']);
  });
});
