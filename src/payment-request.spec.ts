import { buildPaymentRequest } from './payment-request';
import { USDC_ISSUER } from './networks';

const ACCOUNT = 'GD43FU7OFLPKNRMACTYZ7Z7UTY5V3VVF5Q7FBDMUNPMLRT5QOZ6YW5MO';

describe('payment request', () => {
  const expiresAt = new Date('2026-12-20T10:15:00.000Z');
  const req = buildPaymentRequest({ network: 'testnet', destination: ACCOUNT, amountStroops: BigInt(262100000), memo: 'GX000000042', expiresAt });

  it('asks for USDC from Circle on the right network, exact amount, text memo', () => {
    expect(req.asset).toEqual({ code: 'USDC', issuer: USDC_ISSUER.testnet });
    expect(req.amount).toBe('26.2100000');
    expect(req.amount_stroops).toBe('262100000');
    expect(req.memo).toBe('GX000000042');
    expect(req.memo_type).toBe('text');
    expect(req.destination).toBe(ACCOUNT);
    expect(req.network_passphrase).toBe('Test SDF Network ; September 2015');
  });
  it('carries the expiry as timeBounds.maxTime', () => {
    expect(req.time_bounds).toEqual({ min_time: 0, max_time: Math.floor(expiresAt.getTime() / 1000) });
    expect(req.expires_at).toBe('2026-12-20T10:15:00.000Z');
  });
  it('gives a SEP-7 link with the same terms', () => {
    const u = new URL(req.sep7_uri.replace('web+stellar:pay', 'https://x/pay'));
    expect(u.searchParams.get('memo')).toBe('GX000000042');
    expect(u.searchParams.get('memo_type')).toBe('MEMO_TEXT');
    expect(u.searchParams.get('amount')).toBe('26.2100000');
    expect(u.searchParams.get('asset_issuer')).toBe(USDC_ISSUER.testnet);
  });
  it('refuses a bad destination, memo, amount or expiry', () => {
    const ok = { network: 'testnet' as const, destination: ACCOUNT, amountStroops: BigInt(1), memo: 'GX000000001', expiresAt };
    expect(() => buildPaymentRequest({ ...ok, destination: 'GABC' })).toThrow();
    expect(() => buildPaymentRequest({ ...ok, memo: 'order-1' })).toThrow();
    expect(() => buildPaymentRequest({ ...ok, amountStroops: BigInt(0) })).toThrow();
    expect(() => buildPaymentRequest({ ...ok, expiresAt: new Date('nope') })).toThrow();
  });
});
