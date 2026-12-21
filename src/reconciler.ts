import { describe, evaluatePayment, lookupKeyFor, MatchResult } from './match';
import { IncomingDecision, LedgerStore, RequestRow, toView } from './ledger';
import { fromHorizonRecord, ObservedPayment } from './observed-payment';
import { StellarNetwork } from './networks';

/**
 * The payment listener's decisions, independent of where payments come from
 * (Horizon page, Horizon stream, Stellar RPC events) and of the database
 * (LedgerStore). Holds no key, never signs.
 *
 * Restart safety, the rules every source follows:
 *  - each operation is recorded once per (network, operation id), inside the
 *    same transaction as the order's move to `paid`: a crash before commit
 *    leaves nothing, a replay after commit records nothing;
 *  - a source's cursor is saved only after what it covers has committed, and
 *    never moves backwards: a crash replays, it never skips;
 *  - fulfilment is released after commit, through a durable mark (`due` in the
 *    payment's transaction, `releasing` while one hand-over is claimed,
 *    `released` once it is confirmed). A hand-over is never sent twice while
 *    one is in flight. One lost to a crash, or whose send timed out, is handed
 *    over again only when its order is still untouched by fulfilment (no
 *    supplier asked, no code on a line, not queued by a pause) well after the
 *    claim, so nothing is bought twice.
 */

export type HttpGet = (url: string) => Promise<any>;
export type Log = (msg: string) => void;
/**
 * Hands a paid order to fulfilment (ORDER_PAID). Called after commit, at most
 * once per claim. Throw HandOverOutcomeUnknown when the send may have arrived
 * (a timeout); any other throw means nothing reached fulfilment.
 */
export type OnPaid = (orderUuid: string, requestId: string) => void | Promise<void>;
/**
 * A hand-over in two parts. `prepare` runs before the claim, on every try,
 * and must be safe to repeat (it may be a no-op the second time): what has to
 * happen once before fulfilment (the shop's paid step). A throw leaves the
 * release due, for a later try. `send` is the ORDER_PAID itself (see OnPaid).
 */
export interface HandOver {
  prepare?: (orderUuid: string, requestId: string) => Promise<void>;
  send: OnPaid;
}

/** The hand-over may or may not have reached fulfilment (a send that timed out). */
export class HandOverOutcomeUnknown extends Error {}

export interface ReconcilerSettings {
  mode: 'shadow' | 'on';
  network: StellarNetwork;
  account: string;
  horizonUrl: string;
  /** STELLAR_DELIVER: a payment that pays an order releases fulfilment. */
  deliver: boolean;
}

const DECISION: Record<Exclude<MatchResult['decision'], 'ignore'>, IncomingDecision> = {
  attribute: 'attributed',
  hold: 'held',
  refund_due: 'refund_due',
};

/** How long after a request's expiry the sweep waits before closing it. */
export const EXPIRY_GRACE_MS = 120_000;
/** A release still `due` this long after payment is handed over again (if the order is untouched). */
export const RELEASE_RETRY_AFTER_MS = 120_000;
/**
 * A claimed hand-over never confirmed this long after its claim: confirmed when
 * fulfilment has touched the order, else handed over again (Fable review of
 * #429, M4: never while the first may still be on its way).
 */
export const CLAIM_STALE_AFTER_MS = 600_000;
/** A paid order still not handed over after this long is logged as an ALERT on every sweep. */
export const RELEASE_ALERT_AFTER_MS = 15 * 60_000;

export interface TickResult {
  seen: number;
  recorded: number;
  attributed: number;
  held: number;
  refundDue: number;
  expired: number;
  released: number;
  cursor: string | null;
}

export interface ProcessResult {
  decision: IncomingDecision | null;
  /** The order this payment moved to `paid`, if any. */
  paidOrder: string | null;
}

export class PaymentReconciler<T = unknown> {
  constructor(
    private readonly store: LedgerStore<T>,
    private readonly settings: ReconcilerSettings,
    private readonly http: HttpGet,
    private readonly log: Log = () => undefined,
    private readonly clock: () => Date = () => new Date(),
    onPaid: OnPaid | HandOver | null = null,
  ) {
    this.handOver = typeof onPaid === 'function' ? { send: onPaid } : onPaid;
  }

  private readonly handOver: HandOver | null;

  /** Horizon polling: every new page of payments from the saved cursor, then the sweeps. */
  async tick(maxPages = 10, opts: { horizon?: boolean } = {}): Promise<TickResult> {
    const { network, account, horizonUrl } = this.settings;
    const r: TickResult = { seen: 0, recorded: 0, attributed: 0, held: 0, refundDue: 0, expired: 0, released: 0, cursor: null };
    if (opts.horizon !== false) {
      let cursor = (await this.store.cursor(network, account)) ?? '0';
      for (let page = 0; page < maxPages; page++) {
        const url = `${horizonUrl}/accounts/${account}/payments?order=asc&limit=200&join=transactions&cursor=${encodeURIComponent(cursor)}`;
        const body = await this.http(url);
        const records: any[] = body?._embedded?.records ?? [];
        if (records.length === 0) break;
        for (const rec of records) {
          r.seen++;
          count(r, await this.horizonRecord(rec));
          cursor = String(rec.paging_token ?? rec.id);
        }
        // Saved after the page: a crash replays it, and recordIncoming ignores replays.
        await this.store.saveCursor(network, account, cursor);
        if (records.length < 200) break;
      }
      r.cursor = cursor;
    }
    r.expired = await this.expire();
    r.released = await this.releaseDue();
    return r;
  }

  /** One record from the Horizon stream: decided, then the cursor saved past it. */
  async streamRecord(rec: any): Promise<IncomingDecision | null> {
    const outcome = await this.horizonRecord(rec);
    const token = rec?.paging_token ?? rec?.id;
    if (token !== undefined && token !== null) await this.store.saveCursor(this.settings.network, this.settings.account, String(token));
    return outcome;
  }

  /**
   * Applies one Horizon payments record. A record that cannot be read is held
   * for a person and never stalls the source; a failure to decide a readable
   * one (database down) throws, so the cursor stays before it and it is retried.
   */
  async horizonRecord(rec: any): Promise<IncomingDecision | null> {
    let p: ObservedPayment | null;
    try {
      p = fromHorizonRecord(rec, this.settings.account);
    } catch (e) {
      this.log(`stellar record ${rec?.id} unreadable: ${(e as Error)?.message}`);
      return this.holdUnreadable(rec);
    }
    return p ? (await this.process(p)).decision : null;
  }

  /** Applies one observed payment (any source). Returns the decision recorded, or null (ignored or already recorded). */
  async process(p: ObservedPayment): Promise<ProcessResult> {
    const { network, account, mode, deliver } = this.settings;
    // Set inside the transaction, acted on only after it committed: fulfilment
    // must never start for a payment whose record could still roll back.
    let paid: { order: string; request: string } | null = null;
    const decision = await this.store.transaction(async (t) => {
      const key = lookupKeyFor(p);
      const request = 'memo' in key ? await this.store.requestByMemo(key.memo, t) : await this.store.requestByTxHash(key.txHash, t);
      let result = evaluatePayment({ payment: p, order: request ? toView(request) : null, settlementAccount: account, now: this.clock() });
      if (result.decision === 'ignore') return null;
      if (request && result.decision === 'attribute') {
        // The order itself, now: still unpaid, still USD, still the price the request was issued for.
        const order = await this.store.orderForPayment(request.order_uuid, mode === 'on', t);
        const changed =
          !order ||
          ['paid', 'fulfilled', 'partially_fulfilled'].includes(order.status) ||
          (order.currency ?? '').toUpperCase() !== 'USD' ||
          order.final_amount !== request.price_usd;
        if (changed) result = { decision: 'refund_due', reason: 'order_changed', receivedStroops: result.receivedStroops };
      }
      const decision = DECISION[result.decision];
      // A request only counts as tied when the reference (or hash) actually matched it.
      const tied = request && !['no_memo', 'memo_not_text', 'unknown_memo', 'hash_mismatch'].includes(result.reason) ? request : null;
      const fresh = await this.store.recordIncoming(p, network, result.receivedStroops, decision, result.reason, tied, result.refundStroops, t);
      if (!fresh) return null;
      this.log(`stellar ${p.source ?? 'horizon'} ${p.txHash} op ${p.operationId}: ${describe(result)}${tied ? ` order ${tied.order_uuid}` : ''}`);

      if (tied && result.decision === 'attribute') {
        const paidAt = new Date(p.createdAt);
        const moved = await this.store.transition(
          tied.id,
          tied.state,
          'paid',
          { paidTxHash: p.txHash, paidOperationId: p.operationId, paidAt, receivedStroops: result.receivedStroops },
          t,
        );
        if (moved) {
          await this.store.releaseHeldUnderpayments(tied.id, t);
          if (mode === 'on') {
            const synced = await this.store.syncOrderStatus(tied.order_uuid, 'paid', paidAt, t);
            if (synced && deliver) {
              await this.store.markReleaseDue(tied.id, t);
              paid = { order: tied.order_uuid, request: tied.id };
            }
          }
        }
      } else if (tied && result.decision === 'hold' && result.reason === 'underpaid' && tied.state === 'awaiting_payment') {
        const moved = await this.store.transition(tied.id, 'awaiting_payment', 'payment_seen', { receivedStroops: result.receivedStroops }, t);
        if (moved && mode === 'on') await this.store.syncOrderStatus(tied.order_uuid, 'payment_seen', null, t);
      }
      return decision;
    });
    const done = paid as { order: string; request: string } | null;
    if (done) await this.release(done.request, done.order);
    return { decision, paidOrder: done?.order ?? null };
  }

  /**
   * Runs the paid step (prepare), claims the hand-over, sends it, then marks it
   * released. A stale claim is taken over only by compare-and-swap on the
   * claim time it was seen with (`reclaimFrom`). A send that surely failed
   * gives its own claim back (due again, for the sweep); one whose outcome is
   * unknown keeps it, and staleClaims decides later.
   */
  private async release(requestId: string, orderUuid: string, reclaimFrom?: Date): Promise<boolean> {
    if (!this.handOver) {
      this.log(`stellar order ${orderUuid}: deliver on but no fulfilment client; release stays due`);
      return false;
    }
    if (this.handOver.prepare) {
      try {
        await this.handOver.prepare(orderUuid, requestId);
      } catch (e) {
        this.log(`stellar order ${orderUuid}: paid step not done (${(e as Error)?.message}); release stays due`);
        return false;
      }
    }
    const at = this.clock();
    const claimed = reclaimFrom ? await this.store.reclaimRelease(requestId, reclaimFrom, at) : await this.store.claimRelease(requestId, at);
    if (!claimed) return false;
    try {
      await this.handOver.send(orderUuid, requestId);
    } catch (e) {
      if (e instanceof HandOverOutcomeUnknown) {
        this.log(`stellar order ${orderUuid}: ORDER_PAID outcome unknown (${e.message}); checked again after ${CLAIM_STALE_AFTER_MS / 60_000} min`);
        return false;
      }
      this.log(`stellar order ${orderUuid}: ORDER_PAID emit failed: ${(e as Error)?.message}; release stays due`);
      await this.store.unclaimRelease(requestId, at);
      return false;
    }
    if (await this.store.markReleased(requestId, at)) this.log(`stellar order ${orderUuid}: fulfilment released (ORDER_PAID)`);
    return true;
  }

  /**
   * Releases lost to a crash or a failed emit: handed over again when the order
   * is untouched. Claims never confirmed: confirmed when fulfilment touched the
   * order, else taken over (compare-and-swap) and handed over again (the first
   * never arrived). Due releases whose order was delivered another way are
   * settled without a hand-over.
   */
  async releaseDue(): Promise<number> {
    if (!this.settings.deliver || this.settings.mode !== 'on') return 0;
    const now = this.clock().getTime();
    let n = 0;
    for (const { request, touched } of await this.store.staleClaims(new Date(now - CLAIM_STALE_AFTER_MS))) {
      const seen = request.release_claimed_at ? new Date(request.release_claimed_at) : null;
      if (!seen) continue;
      if (touched) {
        if (await this.store.markReleased(request.id, seen)) this.log(`stellar order ${request.order_uuid}: hand-over confirmed by fulfilment, released`);
        continue;
      }
      this.log(`${this.late(request, now)}stellar order ${request.order_uuid}: hand-over claimed but untouched by fulfilment, handing over again`);
      if (await this.release(request.id, request.order_uuid, seen)) n++;
    }
    // Delivered another way while the release was due: the paid step still
    // runs (a shop order gets its Woo status and Points), then it is settled
    // without a hand-over.
    for (const req of await this.store.touchedDue()) {
      if (this.handOver?.prepare) {
        try {
          await this.handOver.prepare(req.order_uuid, req.id);
        } catch (e) {
          this.log(`${this.late(req, now)}stellar order ${req.order_uuid}: delivered another way, paid step not done yet (${(e as Error)?.message})`);
          continue;
        }
      }
      if (await this.store.settleDue(req.id)) this.log(`stellar order ${req.order_uuid}: release was due but fulfilment already touched the order; marked released, not handed over`);
    }
    const due = await this.store.dueReleases(new Date(now - RELEASE_RETRY_AFTER_MS));
    for (const req of due) {
      this.log(`${this.late(req, now)}stellar order ${req.order_uuid}: release still due after restart or failure, handing over again`);
      if (await this.release(req.id, req.order_uuid)) n++;
    }
    return n;
  }

  private readonly alerted = new Map<string, number>();

  /**
   * "ALERT " once a paid order has waited for its hand-over longer than
   * RELEASE_ALERT_AFTER_MS, at most once per that interval per order.
   */
  private late(req: RequestRow, now: number): string {
    if (!req.paid_at || now - new Date(req.paid_at).getTime() <= RELEASE_ALERT_AFTER_MS) return '';
    const last = this.alerted.get(req.order_uuid);
    if (last !== undefined && now - last < RELEASE_ALERT_AFTER_MS) return '';
    if (this.alerted.size > 1000) this.alerted.clear();
    this.alerted.set(req.order_uuid, now);
    return 'ALERT ';
  }

  /** Stores a record that could not be read as held (`invalid_record`), with whatever fields it has. */
  private async holdUnreadable(rec: any): Promise<IncomingDecision | null> {
    const { account } = this.settings;
    const id = rec?.id ?? rec?.paging_token;
    if (!id) return null;
    const p: ObservedPayment = {
      operationId: String(id),
      txHash: typeof rec.transaction_hash === 'string' ? rec.transaction_hash.slice(0, 64) : 'unknown',
      successful: rec.transaction_successful === true,
      type: String(rec.type ?? 'unknown').slice(0, 64),
      from: String(rec.from ?? rec.source_account ?? 'unknown').slice(0, 56),
      to: account,
      assetType: 'native',
      assetCode: null,
      assetIssuer: null,
      amount: '0',
      memoType: 'none',
      memo: null,
      createdAt: Number.isFinite(Date.parse(rec.created_at)) ? rec.created_at : this.clock().toISOString(),
      source: 'horizon',
    };
    return this.holdInvalid(p);
  }

  /** Records `p` as held (`invalid_record`) for a person, with amount 0: never delivered. */
  async holdInvalid(p: ObservedPayment): Promise<IncomingDecision | null> {
    const fresh = await this.store.transaction((t) =>
      this.store.recordIncoming({ ...p, to: this.settings.account }, this.settings.network, BigInt(0), 'held', 'invalid_record', null, undefined, t),
    );
    return fresh ? 'held' : null;
  }

  /**
   * Open requests past expiry plus a grace for source lag (a payment that made
   * the deadline but is read late still pays): awaiting -> expired; underpaid
   * (payment_seen) -> refund due.
   */
  async expire(): Promise<number> {
    const due = await this.store.expiredOpenRequests(new Date(this.clock().getTime() - EXPIRY_GRACE_MS));
    let n = 0;
    for (const req of due) {
      const to = req.state === 'payment_seen' ? 'refund_due' : 'expired';
      const moved = await this.store.transaction(async (t) => {
        const ok = await this.store.transition(req.id, req.state, to, {}, t);
        if (ok && to === 'refund_due') await this.store.releaseHeldUnderpayments(req.id, t);
        return ok;
      });
      if (moved) {
        n++;
        this.log(`stellar request ${req.memo} order ${req.order_uuid}: ${req.state} -> ${to}`);
      }
    }
    return n;
  }
}

export function count(r: { recorded: number; attributed: number; held: number; refundDue: number }, outcome: IncomingDecision | null): void {
  if (!outcome) return;
  r.recorded++;
  if (outcome === 'attributed') r.attributed++;
  else if (outcome === 'held') r.held++;
  else if (outcome === 'refund_due') r.refundDue++;
}
