import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Memo,
  MuxedAccount,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-base';

import { fromStroops, toStroops } from './amount';
import { isOrderMemo } from './memo';
import { NETWORK_PASSPHRASE, StellarNetwork } from './networks';
import { memoFromNumericId, numericIdForMemo, orderReferences } from './order-ref';

/**
 * The transaction the Purchase API hands to an integrator (deliverable 1.3):
 * one USDC `payment` from the payer to the settlement account, MEMO_TEXT = the
 * order memo, timeBounds.maxTime = the request's expiry. Unsigned: the payer
 * signs it with their own key; Genghis never holds it.
 */

export interface PaymentTxInput {
  network: StellarNetwork;
  /** The payer's account and its current sequence number (from Horizon). */
  payer: string;
  sequence: string;
  destination: string;
  assetIssuer: string;
  amountStroops: bigint;
  memo: string;
  expiresAt: Date;
  /** Fee per operation in stroops. */
  fee?: number;
}

export function buildUnsignedPayment(i: PaymentTxInput): { xdr: string; hash: string } {
  if (!StrKey.isValidEd25519PublicKey(i.payer)) throw new Error('payer must be a G... account');
  if (!isOrderMemo(i.memo)) throw new Error('invalid order memo');
  const tx = new TransactionBuilder(new Account(i.payer, i.sequence), {
    fee: String(i.fee ?? 1000),
    networkPassphrase: NETWORK_PASSPHRASE[i.network],
    timebounds: { minTime: 0, maxTime: Math.floor(i.expiresAt.getTime() / 1000) },
  })
    .addOperation(Operation.payment({ destination: i.destination, asset: new Asset('USDC', i.assetIssuer), amount: fromStroops(i.amountStroops) }))
    .addMemo(Memo.text(i.memo))
    .build();
  return { xdr: tx.toXDR(), hash: tx.hash().toString('hex') };
}

/** The muxed address (M...) that names the order: for contract transfers, which carry no memo. */
export function orderMuxedAddress(account: string, memo: string): string {
  return new MuxedAccount(new Account(account, '0'), numericIdForMemo(memo)).accountId();
}

export interface ExpectedPayment {
  network: StellarNetwork;
  destination: string;
  assetIssuer: string;
  amountStroops: bigint;
  memo: string;
  expiresAt: Date;
}

export type SignedCheck =
  | { ok: true; hash: string; source: string }
  | {
      ok: false;
      reason:
        | 'unreadable'
        | 'not_signed'
        | 'bad_signature'
        | 'operations'
        | 'operation_type'
        | 'destination'
        | 'asset'
        | 'amount'
        | 'memo'
        | 'time_bounds';
    };

/**
 * Whether a signed transaction pays exactly this order, checked before the
 * order system relays it: one payment (or path payment that receives exactly
 * the amount) of USDC to the settlement account, naming the order, expiring no
 * later than the request. Anything else is refused and never submitted, so the
 * relay can only ever send payments to Genghis, never an arbitrary transaction.
 */
export function checkSignedPayment(signedXdr: string, e: ExpectedPayment, now: Date): SignedCheck {
  let tx: Transaction;
  try {
    const parsed = TransactionBuilder.fromXDR(String(signedXdr ?? '').trim(), NETWORK_PASSPHRASE[e.network]);
    tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : (parsed as Transaction);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const outer = TransactionBuilder.fromXDR(String(signedXdr).trim(), NETWORK_PASSPHRASE[e.network]);
  if (!outer.signatures?.length || !tx.signatures?.length) return { ok: false, reason: 'not_signed' };
  if (tx.operations.length !== 1) return { ok: false, reason: 'operations' };
  const op: any = tx.operations[0];
  const payer = baseAccount(String(op.source ?? tx.source));
  // A signature from the payer's own key that does not verify over this
  // network's hash means it was signed for another network (or tampered with).
  // Signatures from other signers (multisig) are left to the network to judge.
  if (!payerSignatureValid(tx, payer)) return { ok: false, reason: 'bad_signature' };
  if (op.type !== 'payment' && op.type !== 'pathPaymentStrictReceive') return { ok: false, reason: 'operation_type' };
  let dest = String(op.destination ?? '');
  let muxedId: string | null = null;
  if (StrKey.isValidMed25519PublicKey(dest)) {
    const m = MuxedAccount.fromAddress(dest, '0');
    muxedId = m.id();
    dest = m.baseAccount().accountId();
  }
  if (dest !== e.destination) return { ok: false, reason: 'destination' };
  const asset: Asset = op.type === 'payment' ? op.asset : op.destAsset;
  if (!asset || asset.isNative() || asset.getCode() !== 'USDC' || asset.getIssuer() !== e.assetIssuer) return { ok: false, reason: 'asset' };
  const amount = op.type === 'payment' ? op.amount : op.destAmount;
  let stroops: bigint;
  try {
    stroops = toStroops(String(amount));
  } catch {
    return { ok: false, reason: 'amount' };
  }
  if (stroops !== e.amountStroops) return { ok: false, reason: 'amount' };
  // Every reference the transaction carries must name this order: a text or
  // id memo naming one order and a muxed id naming another is refused.
  const memo = tx.memo;
  const refs = orderReferences({
    memoType: memo.type,
    memo: memo.type === 'text' || memo.type === 'id' ? String(memo.value) : null,
    muxedId,
  });
  const named = refs.length === 1 && refs[0] === e.memo;
  if (!named) return { ok: false, reason: 'memo' };
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
  // No expiry, or later than the request's, or already past: refused.
  if (!maxTime || maxTime > Math.floor(e.expiresAt.getTime() / 1000) || maxTime * 1000 <= now.getTime()) return { ok: false, reason: 'time_bounds' };
  return { ok: true, hash: outer.hash().toString('hex'), source: payer };
}

function baseAccount(address: string): string {
  return StrKey.isValidMed25519PublicKey(address) ? MuxedAccount.fromAddress(address, '0').baseAccount().accountId() : address;
}

function payerSignatureValid(tx: Transaction, payer: string): boolean {
  if (!StrKey.isValidEd25519PublicKey(payer)) return false;
  const key = Keypair.fromPublicKey(payer);
  const hint = key.signatureHint();
  const own = tx.signatures.filter((d) => Buffer.compare(Buffer.from(d.hint()), Buffer.from(hint)) === 0);
  if (!own.length) return true;
  const hash = tx.hash();
  return own.some((d) => key.verify(hash, Buffer.from(d.signature())));
}
