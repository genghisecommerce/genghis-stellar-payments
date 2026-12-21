import { IncomingDecision, IncomingRow, LedgerStore, OrderRow, RequestRow, TransitionExtra } from './ledger';
import { ObservedPayment } from './observed-payment';
import { assertTransition, isOpen, SPARROW_STATUS_FOR, StellarOrderState } from './state';

/**
 * In-memory LedgerStore with the same guarantees the order system's Postgres
 * store gives (deliverable 1.3, public restart test): a transaction is all or
 * nothing (a throw restores the state it started from), one record per
 * (network, operation id), conditional state moves, cursors that never go back.
 * Transactions run one at a time, like the row locks they stand for.
 */

interface State {
  orders: Record<string, OrderRow & { paid_at: string | null; touched: boolean }>;
  requests: Record<string, RequestRow>;
  incoming: Record<string, IncomingRow & { network: string }>;
  cursors: Record<string, string>;
  seq: number;
}

const clone = (s: State): State => structuredClone(s);

export function cursorAfter(next: string, prev: string | null): boolean {
  if (prev === null) return true;
  if (next.length !== prev.length) return next.length > prev.length;
  return next > prev;
}

export class MemoryLedgerStore implements LedgerStore<symbol> {
  private state: State = { orders: {}, requests: {}, incoming: {}, cursors: {}, seq: 0 };
  private queue: Promise<unknown> = Promise.resolve();
  /** Fulfilment hand-overs that reached the fulfilment side (set by the test's onPaid). */
  readonly fulfilled: string[] = [];

  addOrder(uuid: string, finalAmount: string, status = 'created'): void {
    this.state.orders[uuid] = { uuid, status, final_amount: finalAmount, currency: 'USD', paid_at: null, touched: false };
  }

  addRequest(r: Partial<RequestRow> & Pick<RequestRow, 'order_uuid' | 'memo' | 'amount_stroops' | 'price_usd' | 'expires_at' | 'destination' | 'asset_issuer'>): RequestRow {
    const id = String(++this.state.seq);
    const row: RequestRow = {
      id,
      network: 'testnet',
      asset_code: 'USDC',
      expected_tx_hash: null,
      state: 'awaiting_payment',
      received_stroops: '0',
      paid_tx_hash: null,
      paid_operation_id: null,
      paid_at: null,
      created_at: new Date(0),
      state_changed_at: new Date(0),
      release_state: null,
      ...r,
    } as RequestRow;
    this.state.requests[id] = row;
    return row;
  }

  /** Marks an order as handed to a supplier (what the release sweep checks). */
  touch(uuid: string): void {
    this.state.orders[uuid].touched = true;
  }

  order(uuid: string) {
    return this.state.orders[uuid];
  }
  request(id: string) {
    return this.state.requests[id];
  }
  incomingRows() {
    return Object.values(this.state.incoming);
  }

  transaction<R>(fn: (t: symbol) => Promise<R>): Promise<R> {
    const run = async () => {
      const before = clone(this.state);
      try {
        return await fn(Symbol('tx'));
      } catch (e) {
        this.state = before;
        throw e;
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  async requestByMemo(memo: string): Promise<RequestRow | null> {
    return Object.values(this.state.requests).find((r) => r.memo === memo) ?? null;
  }

  async requestByTxHash(txHash: string): Promise<RequestRow | null> {
    const rows = Object.values(this.state.requests).filter((r) => r.expected_tx_hash === txHash);
    return rows[rows.length - 1] ?? null;
  }

  async orderForPayment(uuid: string): Promise<OrderRow | null> {
    const o = this.state.orders[uuid];
    return o ? { uuid: o.uuid, status: o.status, final_amount: o.final_amount, currency: o.currency } : null;
  }

  async recordIncoming(
    p: ObservedPayment,
    network: string,
    receivedStroops: bigint,
    decision: IncomingDecision,
    reason: string,
    request: RequestRow | null,
    refundStroops: bigint | undefined,
  ): Promise<boolean> {
    const key = `${network}:${p.operationId}`;
    if (this.state.incoming[key]) return false;
    this.state.incoming[key] = {
      network,
      operation_id: p.operationId,
      tx_hash: p.txHash,
      op_type: p.type,
      from_account: p.from,
      asset_type: p.assetType,
      asset_code: p.assetCode,
      asset_issuer: p.assetIssuer,
      amount_stroops: receivedStroops.toString(),
      memo_type: p.memoType,
      memo: p.memo,
      ledger_at: new Date(p.createdAt),
      decision,
      reason,
      request_id: request?.id ?? null,
      order_uuid: request?.order_uuid ?? null,
      refund_stroops: refundStroops === undefined ? null : refundStroops.toString(),
      source: p.source ?? 'horizon',
      muxed_id: p.muxedId ?? null,
    };
    return true;
  }

  async transition(requestId: string, from: StellarOrderState, to: StellarOrderState, extra: TransitionExtra = {}): Promise<boolean> {
    assertTransition(from, to);
    const r = this.state.requests[requestId];
    if (!r || r.state !== from) return false;
    r.state = to;
    if (extra.paidTxHash) r.paid_tx_hash = extra.paidTxHash;
    if (extra.paidOperationId) r.paid_operation_id = extra.paidOperationId;
    if (extra.paidAt) r.paid_at = extra.paidAt;
    if (extra.receivedStroops !== undefined) r.received_stroops = extra.receivedStroops.toString();
    return true;
  }

  async releaseHeldUnderpayments(requestId: string): Promise<void> {
    for (const row of Object.values(this.state.incoming)) {
      if (row.request_id === requestId && row.decision === 'held' && row.reason === 'underpaid') row.decision = 'refund_due';
    }
  }

  async syncOrderStatus(orderUuid: string, state: StellarOrderState, paidAt: Date | null): Promise<boolean> {
    const status = SPARROW_STATUS_FOR[state];
    const o = this.state.orders[orderUuid];
    if (!status || !o) return false;
    if (['paid', 'fulfilled', 'partially_fulfilled'].includes(o.status) || o.status === status) return false;
    o.status = status;
    if (status === 'paid') o.paid_at = o.paid_at ?? (paidAt ?? new Date()).toISOString();
    return true;
  }

  async expiredOpenRequests(before: Date): Promise<RequestRow[]> {
    return Object.values(this.state.requests).filter((r) => isOpen(r.state) && new Date(r.expires_at) < before);
  }

  async markReleaseDue(requestId: string): Promise<void> {
    const r = this.state.requests[requestId];
    if (r && !r.release_state) r.release_state = 'due';
  }

  async claimRelease(requestId: string, at: Date): Promise<boolean> {
    const r = this.state.requests[requestId];
    if (!r || r.release_state !== 'due') return false;
    r.release_state = 'releasing';
    r.release_claimed_at = at;
    return true;
  }

  async reclaimRelease(requestId: string, seen: Date, at: Date): Promise<boolean> {
    const r = this.state.requests[requestId];
    if (!r || r.release_state !== 'releasing' || !sameInstant(r.release_claimed_at, seen)) return false;
    r.release_claimed_at = at;
    return true;
  }

  async unclaimRelease(requestId: string, at: Date): Promise<boolean> {
    const r = this.state.requests[requestId];
    if (!r || r.release_state !== 'releasing' || !sameInstant(r.release_claimed_at, at)) return false;
    r.release_state = 'due';
    return true;
  }

  async markReleased(requestId: string, at: Date): Promise<boolean> {
    const r = this.state.requests[requestId];
    if (!r || r.release_state !== 'releasing' || !sameInstant(r.release_claimed_at, at)) return false;
    r.release_state = 'released';
    return true;
  }

  async staleClaims(claimedBefore: Date): Promise<Array<{ request: RequestRow; touched: boolean }>> {
    return Object.values(this.state.requests)
      .filter((r) => r.release_state === 'releasing' && r.state === 'paid' && r.release_claimed_at && new Date(r.release_claimed_at) < claimedBefore)
      .map((r) => ({ request: { ...r }, touched: !!this.state.orders[r.order_uuid]?.touched }));
  }

  async dueReleases(paidBefore: Date): Promise<RequestRow[]> {
    return Object.values(this.state.requests).filter(
      (r) => r.release_state === 'due' && r.state === 'paid' && r.paid_at && new Date(r.paid_at) < paidBefore && !this.state.orders[r.order_uuid]?.touched,
    );
  }

  async touchedDue(): Promise<RequestRow[]> {
    return Object.values(this.state.requests)
      .filter((r) => r.release_state === 'due' && r.state === 'paid' && this.state.orders[r.order_uuid]?.touched)
      .map((r) => ({ ...r }));
  }

  async settleDue(requestId: string): Promise<boolean> {
    const r = this.state.requests[requestId];
    if (!r || r.release_state !== 'due') return false;
    r.release_state = 'released';
    return true;
  }

  async cursor(network: string, account: string): Promise<string | null> {
    return this.state.cursors[`${network}:${account}`] ?? null;
  }

  async saveCursor(network: string, account: string, cursor: string): Promise<void> {
    const key = `${network}:${account}`;
    if (cursorAfter(cursor, this.state.cursors[key] ?? null)) this.state.cursors[key] = cursor;
  }
}

function sameInstant(a: Date | string | null | undefined, b: Date): boolean {
  return !!a && new Date(a).getTime() === b.getTime();
}
