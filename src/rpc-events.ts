import { Address, Asset, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-base';

import { fromStroops } from './amount';
import { LedgerStore } from './ledger';
import { NETWORK_PASSPHRASE, StellarNetwork } from './networks';
import { assertStorable, ObservedPayment } from './observed-payment';
import { count, PaymentReconciler } from './reconciler';

/**
 * Second payment source (deliverable 1.3): Stellar RPC `getEvents` on the USDC
 * Stellar Asset Contract (SAC), `transfer` events whose recipient is the
 * settlement account. Since protocol 23 a classic payment emits the same event,
 * so this source sees every USDC credit through an independent service, and it
 * is the only source for contract transfers (Horizon has no payment record).
 *
 * Measured on testnet 17-12-2026:
 *  - the event id is `<TOID>-<event index>` with the operation index counted
 *    from 0; Horizon's operation id is the same TOID counted from 1, so
 *    Horizon id = event TOID + 1 (payment 09fbb5e8: event 26974868520054784-0,
 *    Horizon 26974868520054785);
 *  - a classic text memo arrives as `to_muxed_id` (a string) in the event value;
 *    a muxed destination as `to_muxed_id` (a u64); no memo, a bare i128 amount;
 *  - a Soroban transaction cannot carry a memo, so a contract transfer names its
 *    order with a muxed destination (order-ref.ts).
 * RPC keeps about 7 days of events (120,960 ledgers on testnet): a cursor older
 * than that restarts at the oldest ledger kept and says so.
 */

export interface RpcEvent {
  id: string;
  type?: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  txHash: string;
  topic: string[];
  value: string;
  inSuccessfulContractCall?: boolean;
}

export type RpcCall = (method: string, params?: unknown) => Promise<any>;

export function sacContractId(code: string, issuer: string, network: StellarNetwork): string {
  return new Asset(code, issuer).contractId(NETWORK_PASSPHRASE[network]);
}

/** getEvents filter: SAC `transfer` events of `contractId` whose recipient is `account`. */
export function transferToFilter(contractId: string, account: string) {
  return {
    type: 'contract',
    contractIds: [contractId],
    topics: [[nativeToScVal('transfer', { type: 'symbol' }).toXDR('base64'), '*', new Address(account).toScVal().toXDR('base64'), '**']],
  };
}

const EVENT_ID = /^(\d{1,19})-(\d{1,10})$/;

/** The event's TOID and index, from its id. */
export function parseEventId(id: string): { toid: bigint; index: number } {
  const m = EVENT_ID.exec(String(id ?? ''));
  if (!m) throw new Error(`unexpected event id ${String(id).slice(0, 40)}`);
  return { toid: BigInt(m[1]), index: Number(m[2]) };
}

/** Horizon's operation id of the operation that emitted the event. */
export function horizonOperationId(eventId: string): string {
  return (parseEventId(eventId).toid + BigInt(1)).toString();
}

/** The ledger a cursor (`<TOID>-<index>`) points into. */
export function cursorLedger(cursor: string): number {
  return Number(parseEventId(cursor).toid >> BigInt(32));
}

/** Operation index (0-based) of the event within its transaction. */
export function eventOperationIndex(eventId: string): number {
  return Number(parseEventId(eventId).toid & BigInt(0xfff));
}

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** Type of operation `index` of a transaction envelope (base64 XDR), Horizon's naming. */
export interface OperationInfo {
  /** snake_case operation type, as Horizon names it. */
  type: string;
  /** The transaction memo: none, text, id, hash or return. */
  memoType: string;
  memo: string | null;
}

/** Type of operation `index` of an envelope, and the transaction's memo. */
export function operationInfoAt(envelopeXdr: string, index: number): OperationInfo {
  const env = xdr.TransactionEnvelope.fromXDR(envelopeXdr, 'base64');
  let ops: xdr.Operation[];
  let memo: xdr.Memo;
  switch (env.switch().name) {
    case 'envelopeTypeTxV0':
      ops = env.v0().tx().operations();
      memo = env.v0().tx().memo();
      break;
    case 'envelopeTypeTx':
      ops = env.v1().tx().operations();
      memo = env.v1().tx().memo();
      break;
    case 'envelopeTypeTxFeeBump':
      ops = env.feeBump().tx().innerTx().v1().tx().operations();
      memo = env.feeBump().tx().innerTx().v1().tx().memo();
      break;
    default:
      throw new Error('unknown envelope type');
  }
  const op = ops[index];
  if (!op) throw new Error(`no operation ${index} in envelope`);
  const kind = memo.switch().name;
  let memoType = 'none';
  let value: string | null = null;
  if (kind === 'memoText') {
    memoType = 'text';
    value = Buffer.from(memo.text() as any).toString('utf8').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
  } else if (kind === 'memoId') {
    memoType = 'id';
    value = memo.id().toString();
  } else if (kind === 'memoHash' || kind === 'memoReturn') {
    memoType = kind === 'memoHash' ? 'hash' : 'return';
    value = Buffer.from((kind === 'memoHash' ? memo.hash() : memo.retHash()) as any).toString('hex');
  }
  return { type: snake(op.body().switch().name), memoType, memo: value };
}

/** Type of operation `index` of an envelope, snake_case. */
export function operationTypeAt(envelopeXdr: string, index: number): string {
  return operationInfoAt(envelopeXdr, index).type;
}

export interface TransferContext {
  account: string;
  contractId: string;
  assetCode: string;
  assetIssuer: string;
  /** Type of the operation that emitted the event (operationTypeAt). */
  opType: string;
  /**
   * The transaction's own memo (operationInfoAt). The event carries either the
   * memo or the muxed id, never both; with this, a payment naming two orders
   * is seen as such by both sources and held.
   */
  txMemo?: { type: string; value: string | null };
}

/**
 * One RPC transfer event -> ObservedPayment, or null when it does not credit
 * `account` through the expected contract and asset. Throws on an event that
 * cannot be read (the caller holds it).
 */
export function fromRpcTransferEvent(ev: RpcEvent, ctx: TransferContext): ObservedPayment | null {
  if (ev.contractId !== ctx.contractId) return null;
  if (ev.inSuccessfulContractCall === false) return null;
  assertStorable(ev.txHash, ev.ledgerClosedAt);
  const topics = ev.topic.map((t) => scValToNative(xdr.ScVal.fromXDR(t, 'base64')));
  if (topics[0] !== 'transfer') return null;
  const to = String(topics[2] ?? '');
  if (to !== ctx.account) return null;
  if (topics[3] !== undefined && topics[3] !== `${ctx.assetCode}:${ctx.assetIssuer}`) return null;
  const value = scValToNative(xdr.ScVal.fromXDR(ev.value, 'base64'));
  const amount = typeof value === 'bigint' ? value : value?.amount;
  if (typeof amount !== 'bigint' || amount < BigInt(0)) throw new Error('transfer amount unreadable');
  const muxed = typeof value === 'bigint' ? undefined : value?.to_muxed_id;
  let memoType = 'none';
  let memo: string | null = null;
  let muxedId: string | null = null;
  if (typeof muxed === 'bigint') muxedId = muxed.toString();
  else if (typeof muxed === 'string') {
    memoType = 'text';
    memo = muxed.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
  } else if (muxed instanceof Uint8Array) {
    memoType = 'hash';
    memo = Buffer.from(muxed).toString('hex').slice(0, 64);
  }
  // The event gave a number (muxed id or memo id): the transaction's own memo
  // is read too, so a payment naming two orders is held by this source as well.
  if (muxedId !== null && ctx.txMemo && (ctx.txMemo.type === 'text' || ctx.txMemo.type === 'id')) {
    memoType = ctx.txMemo.type;
    memo = ctx.txMemo.value;
  }
  const { index } = parseEventId(ev.id);
  const opId = horizonOperationId(ev.id);
  const contract = ctx.opType === 'invoke_host_function';
  return {
    // A classic operation shares Horizon's id (one record across sources); a
    // contract transfer has none there, and one call may emit several transfers.
    operationId: contract ? `${opId}-${index}` : opId,
    txHash: ev.txHash,
    // getEvents returns events of successful transactions only.
    successful: true,
    type: contract ? 'invoke_host_function' : ctx.opType,
    from: String(topics[1] ?? 'unknown').slice(0, 56),
    to,
    assetType: ctx.assetCode.length <= 4 ? 'credit_alphanum4' : 'credit_alphanum12',
    assetCode: ctx.assetCode,
    assetIssuer: ctx.assetIssuer,
    amount: fromStroops(amount),
    memoType,
    memo,
    muxedId,
    createdAt: ev.ledgerClosedAt,
    source: 'rpc',
  };
}

/** What can be kept of an event that cannot be read. */
export function invalidFromEvent(ev: RpcEvent, account: string): ObservedPayment {
  let operationId = `rpc:${String(ev?.id ?? 'unknown').slice(0, 40)}`;
  try {
    operationId = `${horizonOperationId(ev.id)}-${parseEventId(ev.id).index}`;
  } catch {
    /* keep the raw id */
  }
  return {
    operationId,
    txHash: typeof ev?.txHash === 'string' ? ev.txHash.slice(0, 64) : 'unknown',
    successful: true,
    type: 'sac_transfer',
    from: 'unknown',
    to: account,
    assetType: 'native',
    assetCode: null,
    assetIssuer: null,
    amount: '0',
    memoType: 'none',
    memo: null,
    createdAt: Number.isFinite(Date.parse(ev?.ledgerClosedAt)) ? ev.ledgerClosedAt : new Date().toISOString(),
    source: 'rpc',
  };
}

export interface RpcSourceSettings {
  network: StellarNetwork;
  account: string;
  assetCode: string;
  assetIssuer: string;
  /** First run without a cursor: start this many ledgers back (capped at the oldest kept). */
  lookbackLedgers?: number;
}

export interface RpcTickResult {
  seen: number;
  recorded: number;
  attributed: number;
  held: number;
  refundDue: number;
  cursor: string | null;
  /** Ledgers lost to RPC retention before this run (0 when none). */
  gapLedgers: number;
}

/** Where the RPC source keeps its cursor (same table as Horizon's, its own key). */
export function rpcCursorKey(account: string, contractId: string): string {
  return `${account}:rpc:${contractId}`;
}

/** Runs in a row an event's transaction may fail to read before the event is held. */
export const MAX_TX_READ_FAILURES = 3;

export class RpcSource<T = unknown> {
  readonly contractId: string;
  private readonly txFailures = new Map<string, number>();

  constructor(
    private readonly store: LedgerStore<T>,
    private readonly reconciler: PaymentReconciler<T>,
    private readonly settings: RpcSourceSettings,
    private readonly rpc: RpcCall,
    private readonly log: (m: string) => void = () => undefined,
  ) {
    this.contractId = sacContractId(settings.assetCode, settings.assetIssuer, settings.network);
  }

  /** Reads every new transfer event to the account from the saved cursor, up to `maxPages` pages. */
  async tick(maxPages = 20): Promise<RpcTickResult> {
    const { network, account } = this.settings;
    const key = rpcCursorKey(account, this.contractId);
    const r: RpcTickResult = { seen: 0, recorded: 0, attributed: 0, held: 0, refundDue: 0, cursor: null, gapLedgers: 0 };
    const health = await this.rpc('getHealth');
    const oldest = Number(health?.oldestLedger);
    const latest = Number(health?.latestLedger);
    if (!Number.isFinite(oldest) || !Number.isFinite(latest)) throw new Error('RPC getHealth unreadable');
    let cursor = await this.store.cursor(network, key);
    let startLedger: number | null = null;
    if (!cursor) {
      startLedger = Math.max(oldest, latest - (this.settings.lookbackLedgers ?? 120_960));
    } else if (cursorLedger(cursor) < oldest) {
      r.gapLedgers = oldest - cursorLedger(cursor);
      this.log(
        `ALERT stellar rpc: cursor at ledger ${cursorLedger(cursor)} is older than RPC retention (oldest ${oldest}); ` +
          `${r.gapLedgers} ledgers skipped. Classic payments in them are on Horizon; check contract transfers by hand.`,
      );
      cursor = null;
      startLedger = oldest;
    }
    const filter = transferToFilter(this.contractId, account);
    const txInfo = new Map<string, OperationInfo>();
    for (let page = 0; page < maxPages; page++) {
      const params = cursor
        ? { filters: [filter], pagination: { cursor, limit: 100 } }
        : { startLedger, filters: [filter], pagination: { limit: 100 } };
      const res = await this.rpc('getEvents', params);
      const events: RpcEvent[] = res?.events ?? [];
      for (const ev of events) {
        r.seen++;
        // A transaction RPC cannot return right now throws out of the run: the
        // cursor stays before this page and the next run retries it. After
        // MAX_TX_READ_FAILURES runs on the same event it is held for a person
        // and the source moves on (Fable review 1.3, finding 6).
        let info: OperationInfo;
        try {
          info = await this.opInfo(ev, txInfo);
          this.txFailures.delete(ev.id);
        } catch (e) {
          const n = (this.txFailures.get(ev.id) ?? 0) + 1;
          this.txFailures.set(ev.id, n);
          if (n < MAX_TX_READ_FAILURES) throw e;
          this.txFailures.delete(ev.id);
          this.log(`ALERT stellar rpc event ${ev?.id} (tx ${ev?.txHash}): transaction unreadable ${n} times (${(e as Error)?.message}); held`);
          count(r, await this.reconciler.holdInvalid(invalidFromEvent(ev, account)));
          continue;
        }
        let p: ObservedPayment | null;
        try {
          p = fromRpcTransferEvent(ev, {
            account,
            contractId: this.contractId,
            assetCode: this.settings.assetCode,
            assetIssuer: this.settings.assetIssuer,
            opType: info.type,
            txMemo: { type: info.memoType, value: info.memo },
          });
        } catch (e) {
          // The event itself cannot be read: held for a person, never delivered,
          // and the source moves on.
          this.log(`ALERT stellar rpc event ${ev?.id} (tx ${ev?.txHash}) unreadable: ${(e as Error)?.message}`);
          count(r, await this.reconciler.holdInvalid(invalidFromEvent(ev, account)));
          continue;
        }
        if (p) count(r, (await this.reconciler.process(p)).decision);
      }
      const next = typeof res?.cursor === 'string' && res.cursor ? res.cursor : null;
      if (!next) break;
      cursor = next;
      // Saved after the page: a crash replays it, recordIncoming ignores replays.
      await this.store.saveCursor(network, key, cursor);
      if (events.length === 0 && cursorLedger(cursor) >= Number(res?.latestLedger ?? latest)) break;
    }
    r.cursor = cursor;
    return r;
  }

  private async opInfo(ev: RpcEvent, cache: Map<string, OperationInfo>): Promise<OperationInfo> {
    const k = `${ev.txHash}:${eventOperationIndex(ev.id)}`;
    const cached = cache.get(k);
    if (cached) return cached;
    const tx = await this.rpc('getTransaction', { hash: ev.txHash });
    if (tx?.status !== 'SUCCESS' || typeof tx?.envelopeXdr !== 'string') throw new Error(`transaction ${ev.txHash} not readable (${tx?.status})`);
    const info = operationInfoAt(tx.envelopeXdr, eventOperationIndex(ev.id));
    cache.set(k, info);
    return info;
  }
}
