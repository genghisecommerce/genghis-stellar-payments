/**
 * Amounts on Stellar have 7 decimals. Everything here works in stroops
 * (1 unit = 10,000,000 stroops) as BigInt, from decimal strings: no floats ever
 * touch a payment amount.
 */
export const STROOPS_PER_UNIT = BigInt(10000000);

const DECIMAL = /^\d+(\.\d{1,7})?$/;

/** "25.4" -> BigInt(254000000). Throws on anything that is not a plain non-negative decimal with <= 7 decimals. */
export function toStroops(amount: string | number): bigint {
  const s = String(amount).trim();
  if (!DECIMAL.test(s)) throw new Error(`Invalid amount: ${s}`);
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * STROOPS_PER_UNIT + BigInt(frac.padEnd(7, '0'));
}

/** BigInt(254000000) -> "25.4000000" (Horizon's own format). */
export function fromStroops(stroops: bigint): string {
  if (stroops < BigInt(0)) throw new Error('Negative amount');
  const w = stroops / STROOPS_PER_UNIT;
  const f = (stroops % STROOPS_PER_UNIT).toString().padStart(7, '0');
  return `${w}.${f}`;
}

/**
 * A USD order total as the USDC amount to request (1 USD = 1 USDC, set by the
 * server). Accepts the decimal string Postgres returns for NUMERIC columns.
 * Refuses zero, negatives and more than 7 decimals.
 */
export function usdToUsdcStroops(usd: string | number): bigint {
  const s = typeof usd === 'number' ? usd.toFixed(7) : String(usd).trim();
  const stroops = toStroops(s);
  if (stroops <= BigInt(0)) throw new Error('Order total must be positive');
  return stroops;
}
