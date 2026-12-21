import { OrderPaymentView } from './match';
import { ObservedPayment } from './observed-payment';
import { StellarOrderState } from './state';

/**
 * What the reconciler needs from storage. The order system implements it on
 * Postgres (one transaction per payment, row locks); memory-store.ts implements
 * it in memory for the public tests. Nothing else is assumed.
 */

export interface RequestRow {
  id: string;
  order_uuid: string;
  memo: string;
  network: string;
  destination: string;
  asset_code: string;
  asset_issuer: string;
  amount_stroops: string;
  price_usd: string;
  expected_tx_hash: string | null;
  expires_at: Date;
  state: StellarOrderState;
  received_stroops: string;
  paid_tx_hash: string | null;
  paid_operation_id: string | null;
  paid_at: Date | null;
  created_at: Date;
  state_changed_at: Date;
  /**
   * Fulfilment release (1.3): null; `due` (paid, not yet handed to fulfilment);
   * `releasing` (a hand-over was claimed at `release_claimed_at`, not yet
   * confirmed); `released`.
   */
  release_state?: 'due' | 'releasing' | 'released' | null;
  release_claimed_at?: Date | string | null;
}

export type IncomingDecision = 'attributed' | 'held' | 'refund_due' | 'refunded';

export interface IncomingRow {
  operation_id: string;
  tx_hash: string;
  op_type: string;
  from_account: string;
  asset_type: string;
  asset_code: string | null;
  asset_issuer: string | null;
  amount_stroops: string;
  memo_type: string;
  memo: string | null;
  ledger_at: Date;
  decision: IncomingDecision;
  reason: string;
  request_id: string | null;
  order_uuid: string | null;
  refund_stroops: string | null;
  source?: string | null;
  muxed_id?: string | null;
}

export interface OrderRow {
  uuid: string;
  status: string;
  final_amount: string;
  currency: string;
}

export interface TransitionExtra {
  paidTxHash?: string;
  paidOperationId?: string;
  paidAt?: Date;
  receivedStroops?: bigint;
}

export interface LedgerStore<T = unknown> {
  /** Runs `fn` atomically: a throw leaves nothing of it behind. */
  transaction<R>(fn: (t: T) => Promise<R>): Promise<R>;
  requestByMemo(memo: string, t: T): Promise<RequestRow | null>;
  requestByTxHash(txHash: string, t: T): Promise<RequestRow | null>;
  /** The order row inside the payment's transaction, locked when `lock`. */
  orderForPayment(uuid: string, lock: boolean, t: T): Promise<OrderRow | null>;
  /** Records an operation once per (network, operation id). False when it was already recorded. */
  recordIncoming(
    p: ObservedPayment,
    network: string,
    receivedStroops: bigint,
    decision: IncomingDecision,
    reason: string,
    request: RequestRow | null,
    refundStroops: bigint | undefined,
    t: T,
  ): Promise<boolean>;
  /** Moves a request only if it is still in `from`. False when someone moved it first. */
  transition(requestId: string, from: StellarOrderState, to: StellarOrderState, extra: TransitionExtra, t?: T): Promise<boolean>;
  releaseHeldUnderpayments(requestId: string, t?: T): Promise<void>;
  /** Mode `on`: the order's own status follows. True only when this call changed it. */
  syncOrderStatus(orderUuid: string, state: StellarOrderState, paidAt: Date | null, t?: T): Promise<boolean>;
  expiredOpenRequests(before: Date, limit?: number): Promise<RequestRow[]>;
  /** Marks the paid request's fulfilment release as due, inside the payment's transaction. */
  markReleaseDue(requestId: string, t: T): Promise<void>;
  /**
   * Claims the hand-over: `due` -> `releasing`, stamped `at`. True for one
   * caller only; a release in flight is never handed over a second time.
   */
  claimRelease(requestId: string, at: Date): Promise<boolean>;
  /**
   * Takes over a stale claim in one compare-and-swap: only while it is still
   * `releasing` with exactly the claim time `seen`, restamped `at`. Two
   * processes that saw the same stale claim: one wins, the other sends nothing.
   */
  reclaimRelease(requestId: string, seen: Date, at: Date): Promise<boolean>;
  /** The send surely failed (nothing reached fulfilment): `releasing` -> `due`, only for the claim made `at`. */
  unclaimRelease(requestId: string, at: Date): Promise<boolean>;
  /** Marks it released (`releasing` -> `released`), only for the claim made `at`. False otherwise. */
  markReleased(requestId: string, at: Date): Promise<boolean>;
  /**
   * Paid requests whose release is still due, paid before `paidBefore`, and
   * whose order no supplier was ever asked about (so a second release can
   * never buy twice).
   */
  dueReleases(paidBefore: Date, limit?: number): Promise<RequestRow[]>;
  /** Paid requests whose release is due but whose order fulfilment already touched (delivered another way). */
  touchedDue(limit?: number): Promise<RequestRow[]>;
  /** `due` -> `released` without a hand-over (the order was delivered another way). */
  settleDue(requestId: string): Promise<boolean>;
  /**
   * Hand-overs of paid requests claimed before `claimedBefore` and never
   * confirmed (a crash, or a send whose outcome is unknown), each with whether
   * fulfilment has touched its order since (a supplier asked, a code on a
   * line, a pause queue row: each exists only once ORDER_PAID arrived).
   */
  staleClaims(claimedBefore: Date, limit?: number): Promise<Array<{ request: RequestRow; touched: boolean }>>;
  cursor(network: string, account: string): Promise<string | null>;
  /** Never moves a cursor backwards. */
  saveCursor(network: string, account: string, cursor: string): Promise<void>;
}

export function toView(r: RequestRow): OrderPaymentView {
  return {
    memo: r.memo,
    expectedTxHash: r.expected_tx_hash,
    assetCode: r.asset_code,
    assetIssuer: r.asset_issuer,
    amountStroops: BigInt(r.amount_stroops),
    expiresAt: new Date(r.expires_at),
    state: r.state,
  };
}
