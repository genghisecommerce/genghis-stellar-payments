import { fromStroops, toStroops, usdToUsdcStroops } from './amount';

describe('stellar amounts in stroops', () => {
  it('parses decimals exactly, never through floats', () => {
    expect(toStroops('25')).toBe(BigInt(250000000));
    expect(toStroops('25.4')).toBe(BigInt(254000000));
    expect(toStroops('0.0000001')).toBe(BigInt(1));
    expect(toStroops('0.1')).toBe(BigInt(1000000));
    expect(toStroops('922337203685.4775807')).toBe(BigInt('9223372036854775807'));
  });
  it('refuses what is not a plain decimal with at most 7 decimals', () => {
    for (const bad of ['', '-1', '1.00000001', '1e3', 'abc', '1,5', '.5', ' ']) {
      expect(() => toStroops(bad)).toThrow();
    }
  });
  it('formats like Horizon', () => {
    expect(fromStroops(BigInt(254000000))).toBe('25.4000000');
    expect(fromStroops(BigInt(1))).toBe('0.0000001');
    expect(() => fromStroops(-BigInt(1))).toThrow();
  });
  it('turns a USD total into the USDC amount, server side', () => {
    expect(usdToUsdcStroops('26.21')).toBe(BigInt(262100000));
    expect(usdToUsdcStroops(26.21)).toBe(BigInt(262100000));
    expect(usdToUsdcStroops('100.00')).toBe(BigInt(1000000000));
    expect(() => usdToUsdcStroops('0')).toThrow();
    expect(() => usdToUsdcStroops('-5')).toThrow();
  });
});
