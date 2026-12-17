import { Account, Asset, Keypair, Memo, MuxedAccount, Networks, Operation, TransactionBuilder } from '@stellar/stellar-base';

import { USDC_ISSUER } from './networks';
import { buildUnsignedPayment, checkSignedPayment, orderMuxedAddress } from './purchase-tx';

const GENGHIS = 'GD43FU7OFLPKNRMACTYZ7Z7UTY5V3VVF5Q7FBDMUNPMLRT5QOZ6YW5MO';
const USDC = USDC_ISSUER.testnet;
const payer = Keypair.random();
const NOW = new Date('2026-12-20T10:00:00Z');
const expiresAt = new Date('2026-12-20T10:15:00Z');
const expected = { network: 'testnet' as const, destination: GENGHIS, assetIssuer: USDC, amountStroops: BigInt(262100000), memo: 'GX000000042', expiresAt };

function signed(build: (b: TransactionBuilder) => TransactionBuilder, opts: { maxTime?: number; network?: string; sign?: boolean } = {}) {
  const b = new TransactionBuilder(new Account(payer.publicKey(), '100'), {
    fee: '1000',
    networkPassphrase: opts.network ?? Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: opts.maxTime ?? Math.floor(expiresAt.getTime() / 1000) },
  });
  const tx = build(b).build();
  if (opts.sign !== false) tx.sign(payer);
  return tx.toXDR();
}
const pay = (amount = '26.21', dest = GENGHIS, asset = new Asset('USDC', USDC)) => Operation.payment({ destination: dest, asset, amount });

describe('Purchase API transaction: unsigned payment and the signed-transaction check', () => {
  it('builds the unsigned payment of the order, which passes the check once signed', () => {
    const t = buildUnsignedPayment({ ...expected, payer: payer.publicKey(), sequence: '100' });
    const tx = TransactionBuilder.fromXDR(t.xdr, Networks.TESTNET) as any;
    expect(tx.signatures).toHaveLength(0);
    expect(tx.memo.value.toString()).toBe('GX000000042');
    expect(tx.operations[0]).toMatchObject({ type: 'payment', destination: GENGHIS, amount: '26.2100000' });
    expect(tx.sequence).toBe('101');
    tx.sign(payer);
    expect(checkSignedPayment(tx.toXDR(), expected, NOW)).toEqual({ ok: true, hash: t.hash, source: payer.publicKey() });
  });

  it('the order muxed address carries the memo digits', () => {
    const m = orderMuxedAddress(GENGHIS, 'GX000000042');
    expect(MuxedAccount.fromAddress(m, '0').id()).toBe('42');
    expect(MuxedAccount.fromAddress(m, '0').baseAccount().accountId()).toBe(GENGHIS);
  });

  it('accepts a path payment receiving exactly the amount, and a muxed destination naming the order', () => {
    const path = signed((b) =>
      b.addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '100', destination: GENGHIS, destAsset: new Asset('USDC', USDC), destAmount: '26.21', path: [] })).addMemo(Memo.text('GX000000042')),
    );
    expect(checkSignedPayment(path, expected, NOW).ok).toBe(true);
    const muxed = signed((b) => b.addOperation(pay('26.21', orderMuxedAddress(GENGHIS, 'GX000000042'))));
    expect(checkSignedPayment(muxed, expected, NOW).ok).toBe(true);
  });

  it.each([
    ['unsigned', signed((b) => b.addOperation(pay()).addMemo(Memo.text('GX000000042')), { sign: false }), 'not_signed'],
    ['another network', signed((b) => b.addOperation(pay()).addMemo(Memo.text('GX000000042')), { network: Networks.PUBLIC }), 'bad_signature'],
    ['two operations', signed((b) => b.addOperation(pay()).addOperation(pay()).addMemo(Memo.text('GX000000042'))), 'operations'],
    ['not a payment', signed((b) => b.addOperation(Operation.bumpSequence({ bumpTo: '200' })).addMemo(Memo.text('GX000000042'))), 'operation_type'],
    ['another destination', signed((b) => b.addOperation(pay('26.21', Keypair.random().publicKey())).addMemo(Memo.text('GX000000042'))), 'destination'],
    ['XLM', signed((b) => b.addOperation(pay('26.21', GENGHIS, Asset.native())).addMemo(Memo.text('GX000000042'))), 'asset'],
    ['another issuer', signed((b) => b.addOperation(pay('26.21', GENGHIS, new Asset('USDC', Keypair.random().publicKey()))).addMemo(Memo.text('GX000000042'))), 'asset'],
    ['one stroop short', signed((b) => b.addOperation(pay('26.2099999')).addMemo(Memo.text('GX000000042'))), 'amount'],
    ['more than asked', signed((b) => b.addOperation(pay('26.22')).addMemo(Memo.text('GX000000042'))), 'amount'],
    ['another memo', signed((b) => b.addOperation(pay()).addMemo(Memo.text('GX000000043'))), 'memo'],
    ['no memo', signed((b) => b.addOperation(pay())), 'memo'],
    ['memo naming this order, muxed id naming another', signed((b) => b.addOperation(pay('26.21', orderMuxedAddress(GENGHIS, 'GX000000043'))).addMemo(Memo.text('GX000000042'))), 'memo'],
    ['memo id naming another order', signed((b) => b.addOperation(pay()).addMemo(Memo.id('43'))), 'memo'],
    ['expiry later than the request', signed((b) => b.addOperation(pay()).addMemo(Memo.text('GX000000042')), { maxTime: Math.floor(expiresAt.getTime() / 1000) + 1 }), 'time_bounds'],
    ['already expired', signed((b) => b.addOperation(pay()).addMemo(Memo.text('GX000000042')), { maxTime: Math.floor(NOW.getTime() / 1000) }), 'time_bounds'],
    ['garbage', 'AAAA', 'unreadable'],
  ])('refuses %s', (_name, xdr, reason) => {
    expect(checkSignedPayment(xdr as string, expected, NOW)).toEqual({ ok: false, reason });
  });
});
