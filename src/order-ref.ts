import { isOrderMemo } from './memo';

/**
 * How a payment names its order (deliverable 1.3).
 *
 * 1. MEMO_TEXT `GX` + nine digits: classic payments (1.1).
 * 2. A numeric id N < 10^9, read as the memo `GX` + N on nine digits. It arrives as
 *    - the muxed id of an `M...` destination (SEP-23): the only way a contract
 *      transfer (SAC `transfer`) can name an order, because a Soroban transaction
 *      carries no memo (testnet refuses it: "Soroban transactions do not support memos");
 *    - a MEMO_ID on a classic payment (exchanges that only send numeric memos);
 *    - `to_muxed_id` of a Stellar RPC transfer event (CAP-67), which carries either.
 * A payment naming two different orders is held (`conflicting_reference`).
 */

const DIGITS = /^\d{1,20}$/;
const LIMIT = BigInt(1_000_000_000);

/** `GX` + nine digits for a numeric id below 10^9, otherwise null. */
export function memoFromNumericId(id: unknown): string | null {
  if (id === null || id === undefined) return null;
  const s = String(id).trim();
  if (!DIGITS.test(s)) return null;
  const n = BigInt(s);
  if (n >= LIMIT) return null;
  return `GX${n.toString().padStart(9, '0')}`;
}

/** The numeric id (muxed id) that names the order of `memo`. */
export function numericIdForMemo(memo: string): string {
  if (!isOrderMemo(memo)) throw new Error('Invalid order memo');
  return BigInt(memo.slice(2)).toString();
}

export interface ReferencedPayment {
  memoType: string;
  memo: string | null;
  muxedId?: string | null;
}

/** Every order memo the payment names: text memo, muxed id, memo id. */
export function orderReferences(p: ReferencedPayment): string[] {
  const out = new Set<string>();
  if (p.memoType === 'text' && isOrderMemo(p.memo)) out.add(p.memo as string);
  const fromMuxed = memoFromNumericId(p.muxedId);
  if (fromMuxed) out.add(fromMuxed);
  if (p.memoType === 'id') {
    const fromId = memoFromNumericId(p.memo);
    if (fromId) out.add(fromId);
  }
  return [...out];
}

/** True when the payment names two different orders (e.g. text memo A, muxed id B). */
export function conflictingReferences(p: ReferencedPayment): boolean {
  return orderReferences(p).length > 1;
}

/**
 * The order memo a payment names, or null when it names none or names two
 * different orders: such a payment is held, never credited to either (both
 * sources see both references, so the outcome never depends on which source
 * saw it first).
 */
export function orderReference(p: ReferencedPayment): string | null {
  const refs = orderReferences(p);
  return refs.length === 1 ? refs[0] : null;
}
