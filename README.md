# genghis-stellar-payments

The Stellar USDC payment rules of the Genghis order system: payment requests, the order state machine and payment reconciliation. Deliverable 1.1 of Genghis's Stellar Community Fund award (SCF #46).

`src/` is a mirror of the `src/stellar/core/` folder of the Genghis order system. The order system itself is a private repository; this folder runs inside it unchanged. The tests here are the failure-path suite, run in CI on every push.

## What it does

| File | Role |
|---|---|
| `amount.ts` | Amounts in stroops (BigInt). A decimal with more than 7 places, a sign or an exponent is refused. No floats touch an amount. |
| `memo.ts` | The order reference: `GX` + nine digits, sent as `MEMO_TEXT`. The order system stores every memo it issues under a unique constraint and never reuses one. |
| `payment-request.ts` | What a wallet needs to pay an order: the Genghis account, USDC from Circle, the exact amount, the memo, and the expiry as `timeBounds.maxTime`. Also a SEP-7 link. |
| `state.ts` | The order's Stellar states (`created`, `awaiting_payment`, `payment_seen`, `paid`, `fulfilled`, `expired`, `failed`, `refund_due`, `refunded`) and a closed transition table. A move that is not in the table throws. |
| `observed-payment.ts` | Turns a Horizon `/accounts/{id}/payments` record into one incoming payment. A path payment counts for the USDC it delivers. |
| `match.ts` | The reconciliation rules (below). |

## Reconciliation rules

A payment moves an order to `paid` only when all of these hold. It must be tied to an open order by its text memo, or by an expected transaction hash. It must be USDC from Circle's issuer and at least the requested amount in stroops. It must land before the order expires, in a successful transaction sent to the Genghis account. Otherwise the order is not delivered.

| Payment | Decision |
|---|---|
| No memo, or a memo that is not text | held for manual reconciliation |
| Unknown memo | held |
| XLM sent directly | refund due, order stays unpaid |
| "USDC" from another issuer, or another asset | refund due |
| Less than requested, before expiry | held; the order stays open until expiry, then refund due |
| Landed after expiry | refund due |
| Second payment for an order already paid | refund due |
| Exact amount | paid |
| More than requested | paid, the difference refund due |

Refunds are sent by the Outgoing payments service (deliverable 2.3).

## Run the tests

```bash
npm ci
npm test
```

## Testnet

- Settlement account (testnet): [`GD43FU7OFLPKNRMACTYZ7Z7UTY5V3VVF5Q7FBDMUNPMLRT5QOZ6YW5MO`](https://stellar.expert/explorer/testnet/account/GD43FU7OFLPKNRMACTYZ7Z7UTY5V3VVF5Q7FBDMUNPMLRT5QOZ6YW5MO). It has a USDC trustline and two signers. The master key has weight 3 and is kept offline. The outgoing-payments signer has weight 2. Thresholds are low 1, medium 2, high 3. So the outgoing signer can send a payment but cannot change signers. The payment listener holds no key. Setup: [`evidence/testnet-account.json`](evidence/testnet-account.json), made by `scripts/setup-testnet-account.mjs`.
- `scripts/run-evidence.mjs` pays real testnet orders in the order system for each case above and reads their state back. The results, with transaction hashes, are in [`evidence/`](evidence/) and in the [deliverable report](https://github.com/genghisecommerce/genghis-stellar-docs/blob/main/deliverables/1.1.md).

No secret is in this repository: the scripts read keys from a file outside it.

## Licence

MIT
