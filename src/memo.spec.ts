import { isOrderMemo, newOrderMemo } from './memo';

describe('order memo', () => {
  it('is GX + nine digits', () => {
    expect(newOrderMemo(() => 42)).toBe('GX000000042');
    expect(newOrderMemo(() => 999999999)).toBe('GX999999999');
    expect(isOrderMemo(newOrderMemo())).toBe(true);
  });
  it('fits a Stellar MEMO_TEXT (28 bytes)', () => {
    expect(Buffer.byteLength(newOrderMemo(), 'utf8')).toBeLessThanOrEqual(28);
  });
  it('rejects other shapes', () => {
    for (const bad of ['GX12345678', 'GX1234567890', 'gx123456789', 'GX12345678a', '123456789', null, 42, undefined]) {
      expect(isOrderMemo(bad)).toBe(false);
    }
  });
  it('refuses a broken random source', () => {
    expect(() => newOrderMemo(() => 1_000_000_000)).toThrow();
    expect(() => newOrderMemo(() => -1)).toThrow();
    expect(() => newOrderMemo(() => 1.5)).toThrow();
  });
});
