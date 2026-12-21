/**
 * One incoming payment operation as the listener sees it, independent of the
 * source: Horizon (payments of the account) or Stellar RPC (`transfer` events of
 * the USDC contract). Both sources give a classic operation the same id, so a
 * payment seen twice is recorded once.
 */
export interface ObservedPayment {
  /**
   * Horizon operation id (TOID: ledger, transaction order, operation index), also
   * Horizon's paging token. The RPC source derives the same id from its event id;
   * a contract transfer (Horizon has no payment record for it) adds `:<event index>`.
   */
  operationId: string;
  txHash: string;
  /** False when the transaction failed: such an operation moved nothing. */
  successful: boolean;
  /** Operation type as Horizon names it. */
  type: string;
  from: string;
  to: string;
  assetType: 'native' | 'credit_alphanum4' | 'credit_alphanum12';
  assetCode: string | null;
  assetIssuer: string | null;
  /** Amount received by `to`, decimal string with up to 7 decimals. */
  amount: string;
  memoType: string;
  memo: string | null;
  /** Muxed id of an `M...` destination, or RPC `to_muxed_id` when it is a number (see order-ref.ts). */
  muxedId?: string | null;
  /** Ledger close time, ISO. */
  createdAt: string;
  /** Which source recorded it: horizon (default) or rpc. */
  source?: 'horizon' | 'rpc';
}

const TX_HASH = /^[0-9a-f]{64}$/;

/** Throws on a transaction hash or ledger time that cannot be stored. */
export function assertStorable(txHash: unknown, createdAt: unknown): void {
  if (typeof txHash !== 'string' || !TX_HASH.test(txHash)) throw new Error('transaction hash missing or malformed');
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) throw new Error('ledger time unreadable');
}

/** Memo text as stored: control characters (a NUL breaks Postgres text) removed, at most 64 characters. */
export function cleanMemo(m: unknown): string | null {
  if (m === null || m === undefined) return null;
  return String(m).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
}

const RECEIVING_TYPES = new Set(['payment', 'path_payment_strict_receive', 'path_payment_strict_send', 'create_account', 'account_merge']);

const MUXED_ID = /^\d{1,20}$/;

/**
 * Horizon `/accounts/{id}/payments?join=transactions` record -> ObservedPayment,
 * or null when the operation does not send anything to `account` (outgoing
 * payments, trustline changes, other parties' operations).
 * Path payments carry the destination asset and amount, which is what we receive.
 * Contract transfers (`invoke_host_function`) are left to the Stellar RPC source
 * (rpc-events.ts), which reads them from the USDC contract's own events: two
 * sources deciding the same transfer under different ids would decide it twice.
 */
export function fromHorizonRecord(r: any, account: string): ObservedPayment | null {
  if (!r || !RECEIVING_TYPES.has(r.type)) return null;
  let to: string;
  let from: string;
  let amount: string;
  let assetType = r.asset_type;
  let assetCode = r.asset_code ?? null;
  let assetIssuer = r.asset_issuer ?? null;
  // create_account is the account's own funding, once in its life: not a payment.
  if (r.type === 'create_account') return null;
  if (r.type === 'account_merge') {
    // Horizon gives no amount on the merge record: treated as XLM of unknown size, never attributable.
    to = r.into;
    from = r.account;
    amount = '0';
    assetType = 'native';
    assetCode = null;
    assetIssuer = null;
  } else {
    to = r.to;
    from = r.from;
    amount = r.amount;
  }
  if (to !== account) return null;
  const tx = r.transaction ?? {};
  // A record the database could not store must never reach it: the caller
  // holds it as unreadable and the source moves on, instead of stalling.
  assertStorable(r.transaction_hash ?? tx.hash, r.created_at);
  return {
    operationId: String(r.id),
    txHash: r.transaction_hash ?? tx.hash,
    // Fail closed: only an explicit true counts as a transaction that moved value.
    successful: r.transaction_successful === true,
    type: r.type,
    from,
    to,
    assetType,
    assetCode: assetType === 'native' ? null : assetCode,
    assetIssuer: assetType === 'native' ? null : assetIssuer,
    amount,
    memoType: tx.memo_type ?? 'none',
    memo: tx.memo_type && tx.memo_type !== 'none' ? cleanMemo(tx.memo) : null,
    muxedId: r.type !== 'account_merge' && MUXED_ID.test(String(r.to_muxed_id ?? '')) ? String(r.to_muxed_id) : null,
    createdAt: r.created_at,
    source: 'horizon',
  };
}
