import { fromStroops, toStroops } from './amount';
import { isOrderMemo } from './memo';
import { ObservedPayment } from './observed-payment';
import { isOpen, StellarOrderState } from './state';

/**
 * Reconciliation rules: is this incoming payment the payment of this order?
 * Pure: no network, no database, no floats. Ported from the testnet PoC
 * (genghis-stellar-poc src/match.js) and hardened for the order system.
 *
 * A payment that cannot be tied to an open order with the right asset, issuer
 * and amount is never delivered.
 */

/** The order side, as the payment request recorded it. */
export interface OrderPaymentView {
  memo: string;
  /** For paths that tie by transaction hash (x402, Near Intents). */
  expectedTxHash?: string | null;
  assetCode: string;
  assetIssuer: string;
  amountStroops: bigint;
  expiresAt: Date;
  state: StellarOrderState;
}

export type MatchDecision =
  /** Not a payment to us that moved value: nothing to record. */
  | 'ignore'
  /** Tied to the order, right asset, issuer, amount, in time: the order is paid. */
  | 'attribute'
  /** Kept, not delivered, waiting for a person or for the order's expiry. */
  | 'hold'
  /** Not delivered; the money goes back to the sender (Outgoing payments service). */
  | 'refund_due';

export type MatchReason =
  | 'not_to_settlement_account'
  | 'transaction_failed'
  | 'no_memo'
  | 'memo_not_text'
  | 'unknown_memo'
  | 'hash_mismatch'
  | 'wrong_asset'
  | 'wrong_issuer'
  | 'after_expiry'
  | 'order_not_open'
  | 'underpaid'
  | 'exact'
  | 'overpaid'
  | 'invalid_amount'
  | 'unsupported_operation'
  | 'order_changed';

export interface MatchResult {
  decision: MatchDecision;
  reason: MatchReason;
  receivedStroops: bigint;
  /** Overpayment only: the difference to send back. */
  refundStroops?: bigint;
}

/**
 * How to look the order up for this payment: by its text memo when it has the
 * shape of an order memo, otherwise by its transaction hash (expected-hash paths).
 */
export function lookupKeyFor(p: ObservedPayment): { memo: string } | { txHash: string } {
  if (p.memoType === 'text' && isOrderMemo(p.memo)) return { memo: p.memo };
  return { txHash: p.txHash };
}

export interface EvaluateInput {
  payment: ObservedPayment;
  /** The order found by lookupKeyFor, or null when nothing matched. */
  order: OrderPaymentView | null;
  settlementAccount: string;
  now: Date;
}

export function evaluatePayment({ payment: p, order, settlementAccount, now }: EvaluateInput): MatchResult {
  let received: bigint;
  try {
    received = toStroops(p.amount);
  } catch {
    return { decision: 'hold', reason: 'invalid_amount', receivedStroops: BigInt(0) };
  }
  if (p.to !== settlementAccount) return { decision: 'ignore', reason: 'not_to_settlement_account', receivedStroops: received };
  if (!p.successful) return { decision: 'ignore', reason: 'transaction_failed', receivedStroops: received };
  // Contract transfers are reconciled from the RPC source in 1.3: kept, never delivered here.
  if (p.type === 'invoke_host_function') return { decision: 'hold', reason: 'unsupported_operation', receivedStroops: received };

  const tiedByHash = !!order?.expectedTxHash && order.expectedTxHash === p.txHash;
  if (!tiedByHash) {
    if (p.memoType === 'none' || p.memo === null || p.memo === '') return { decision: 'hold', reason: 'no_memo', receivedStroops: received };
    if (p.memoType !== 'text') return { decision: 'hold', reason: 'memo_not_text', receivedStroops: received };
    if (!order || order.memo !== p.memo) return { decision: 'hold', reason: 'unknown_memo', receivedStroops: received };
    if (order.expectedTxHash && order.expectedTxHash !== p.txHash) return { decision: 'hold', reason: 'hash_mismatch', receivedStroops: received };
  }

  // From here the payment is tied to `order`.
  if (p.assetType === 'native' || p.assetCode !== order.assetCode) return { decision: 'refund_due', reason: 'wrong_asset', receivedStroops: received };
  if (p.assetIssuer !== order.assetIssuer) return { decision: 'refund_due', reason: 'wrong_issuer', receivedStroops: received };

  const paidAt = Date.parse(p.createdAt);
  if (!Number.isFinite(paidAt) || paidAt > order.expiresAt.getTime()) return { decision: 'refund_due', reason: 'after_expiry', receivedStroops: received };
  if (!isOpen(order.state)) return { decision: 'refund_due', reason: 'order_not_open', receivedStroops: received };

  if (received < order.amountStroops) {
    // The order stays open until expiry, then refund due (section 13).
    if (now.getTime() > order.expiresAt.getTime()) return { decision: 'refund_due', reason: 'underpaid', receivedStroops: received };
    return { decision: 'hold', reason: 'underpaid', receivedStroops: received };
  }
  if (received > order.amountStroops) {
    return { decision: 'attribute', reason: 'overpaid', receivedStroops: received, refundStroops: received - order.amountStroops };
  }
  return { decision: 'attribute', reason: 'exact', receivedStroops: received };
}

/** Human-readable one-liner for logs and the evidence report. */
export function describe(r: MatchResult): string {
  const extra = r.refundStroops ? `, refund ${fromStroops(r.refundStroops)}` : '';
  return `${r.decision} (${r.reason}, received ${fromStroops(r.receivedStroops)}${extra})`;
}
