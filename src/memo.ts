import { randomInt } from 'crypto';

/**
 * The order reference carried as the transaction's MEMO_TEXT: "GX" + nine digits.
 * Issued by the order system, unique, never reused (the database keeps every
 * memo ever issued under a UNIQUE constraint and never deletes a row).
 */
export const MEMO_PATTERN = /^GX\d{9}$/;

export function isOrderMemo(memo: unknown): memo is string {
  return typeof memo === 'string' && MEMO_PATTERN.test(memo);
}

/** A fresh random candidate. The caller inserts it and retries on a unique violation. */
export function newOrderMemo(rand: (max: number) => number = (max) => randomInt(0, max)): string {
  const n = rand(1_000_000_000);
  if (!Number.isInteger(n) || n < 0 || n >= 1_000_000_000) throw new Error('memo source out of range');
  return `GX${String(n).padStart(9, '0')}`;
}
