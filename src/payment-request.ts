import { fromStroops } from './amount';
import { isOrderMemo } from './memo';
import { ACCOUNT_ID, NETWORK_PASSPHRASE, StellarNetwork, USDC_ISSUER } from './networks';

/**
 * What the buyer's wallet needs to pay one order: one USDC `payment` to the
 * Genghis account, MEMO_TEXT = the order memo, timeBounds.maxTime = expiry.
 */
export interface StellarPaymentRequest {
  network: StellarNetwork;
  network_passphrase: string;
  destination: string;
  asset: { code: 'USDC'; issuer: string };
  amount: string;
  amount_stroops: string;
  memo: string;
  memo_type: 'text';
  time_bounds: { min_time: number; max_time: number };
  expires_at: string;
  /** SEP-7 payment link for wallets that read it. */
  sep7_uri: string;
}

export interface BuildRequestInput {
  network: StellarNetwork;
  destination: string;
  amountStroops: bigint;
  memo: string;
  expiresAt: Date;
}

export function buildPaymentRequest(i: BuildRequestInput): StellarPaymentRequest {
  if (!ACCOUNT_ID.test(i.destination)) throw new Error('Invalid destination account');
  if (!isOrderMemo(i.memo)) throw new Error('Invalid order memo');
  if (i.amountStroops <= BigInt(0)) throw new Error('Amount must be positive');
  const maxTime = Math.floor(i.expiresAt.getTime() / 1000);
  if (!Number.isFinite(maxTime) || maxTime <= 0) throw new Error('Invalid expiry');
  const amount = fromStroops(i.amountStroops);
  const issuer = USDC_ISSUER[i.network];
  const passphrase = NETWORK_PASSPHRASE[i.network];
  const q = new URLSearchParams({
    destination: i.destination,
    amount,
    asset_code: 'USDC',
    asset_issuer: issuer,
    memo: i.memo,
    memo_type: 'MEMO_TEXT',
    network_passphrase: passphrase,
  });
  return {
    network: i.network,
    network_passphrase: passphrase,
    destination: i.destination,
    asset: { code: 'USDC', issuer },
    amount,
    amount_stroops: i.amountStroops.toString(),
    memo: i.memo,
    memo_type: 'text',
    time_bounds: { min_time: 0, max_time: maxTime },
    expires_at: new Date(maxTime * 1000).toISOString(),
    sep7_uri: `web+stellar:pay?${q.toString()}`,
  };
}
