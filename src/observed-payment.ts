/**
 * One incoming payment operation as the listener sees it, independent of the
 * source (Horizon today; Stellar RPC events in 1.3).
 */
export interface ObservedPayment {
  /** Horizon operation id (unique per operation, also the paging token). */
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
  /** Ledger close time, ISO. */
  createdAt: string;
}

/** Memo text as stored: control characters (a NUL breaks Postgres text) removed, at most 64 characters. */
export function cleanMemo(m: unknown): string | null {
  if (m === null || m === undefined) return null;
  return String(m).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
}

const RECEIVING_TYPES = new Set([
  'payment',
  'path_payment_strict_receive',
  'path_payment_strict_send',
  'create_account',
  'account_merge',
  'invoke_host_function',
]);

/**
 * Horizon `/accounts/{id}/payments?join=transactions` record -> ObservedPayment,
 * or null when the operation does not send anything to `account` (outgoing
 * payments, trustline changes, other parties' operations).
 * Path payments carry the destination asset and amount, which is what we receive.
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
  if (r.type === 'invoke_host_function') {
    // A contract transfer (SAC) crediting the account. Read from asset_balance_changes;
    // recorded and held in 1.1 (the RPC second source of 1.3 reconciles these).
    const c = (r.asset_balance_changes ?? []).find((x: any) => x?.to === account && x?.type === 'transfer');
    if (!c) return null;
    to = c.to;
    from = c.from ?? r.source_account ?? 'unknown';
    amount = c.amount;
    assetType = c.asset_type;
    assetCode = c.asset_code ?? null;
    assetIssuer = c.asset_issuer ?? null;
  } else if (r.type === 'account_merge') {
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
    createdAt: r.created_at,
  };
}
