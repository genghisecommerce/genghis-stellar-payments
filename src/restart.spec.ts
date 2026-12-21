import { LedgerStore } from './ledger';
import { MemoryLedgerStore } from './memory-store';
import { USDC_ISSUER } from './networks';
import { ObservedPayment } from './observed-payment';
import { CLAIM_STALE_AFTER_MS, HandOverOutcomeUnknown, PaymentReconciler, ReconcilerSettings, RELEASE_RETRY_AFTER_MS } from './reconciler';

/**
 * Deliverable 1.3, completion check: "restarting the listener in the middle of
 * a payment loses and duplicates no order". The listener is stopped (a thrown
 * "crash") at every step it takes, then started again on the same storage:
 * every order must end paid exactly once and be handed to fulfilment exactly
 * once, every payment recorded exactly once.
 */

const GENGHIS = 'GD43FU7OFLPKNRMACTYZ7Z7UTY5V3VVF5Q7FBDMUNPMLRT5QOZ6YW5MO';
const BUYER = 'GD2XBK2DOWZWLWVFHAMQP7GIMCS3BCMUO2VY25SBGOWGV6DMT4G3RW6P';
const USDC = USDC_ISSUER.testnet;
const T0 = new Date('2026-12-20T10:00:00Z');
const settings: ReconcilerSettings = { mode: 'on', network: 'testnet', account: GENGHIS, horizonUrl: 'https://horizon.test', deliver: true };

class Crash extends Error {
  constructor(at: string) {
    super(`crash at ${at}`);
  }
}

/** Throws at the n-th call of any store method or of the fulfilment hand-over (n = 0: never). */
class CrashPlan {
  calls = 0;
  readonly names: string[] = [];
  constructor(private readonly at: number) {}
  step(name: string): void {
    this.calls++;
    this.names.push(name);
    if (this.calls === this.at) throw new Crash(name);
  }
}

function crashing(store: MemoryLedgerStore, plan: CrashPlan): LedgerStore<symbol> {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function' || prop === 'transaction') return typeof v === 'function' ? v.bind(target) : v;
      return async (...args: unknown[]) => {
        plan.step(String(prop));
        const out = await v.apply(target, args);
        // A crash right after the call returned, before the caller saw it.
        plan.step(`${String(prop)}:after`);
        return out;
      };
    },
  }) as unknown as LedgerStore<symbol>;
}

let op = 5000;
function horizonRecord(memo: string | null, amount: string) {
  const id = String(++op);
  const hash = id.padStart(64, '0');
  return {
    id,
    paging_token: id,
    type: 'payment',
    transaction_successful: true,
    created_at: '2026-12-20T10:01:00Z',
    transaction_hash: hash,
    from: BUYER,
    to: GENGHIS,
    amount,
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: USDC,
    transaction: { hash, memo_type: memo ? 'text' : 'none', memo: memo ?? undefined },
  };
}

function horizon(records: any[]) {
  return async (url: string) => {
    const cursor = new URL(url).searchParams.get('cursor') ?? '0';
    return { _embedded: { records: records.filter((r) => BigInt(r.paging_token) > BigInt(cursor)).slice(0, 200) } };
  };
}

interface World {
  store: MemoryLedgerStore;
  orders: string[];
  requests: string[];
  records: any[];
  handedOver: string[];
}

function world(n = 4): World {
  const store = new MemoryLedgerStore();
  const orders: string[] = [];
  const requests: string[] = [];
  const records: any[] = [];
  for (let i = 0; i < n; i++) {
    const uuid = `00000000-0000-4000-8000-00000000000${i}`;
    const memo = `GX${String(100 + i).padStart(9, '0')}`;
    store.addOrder(uuid, '26.21');
    const r = store.addRequest({
      order_uuid: uuid,
      memo,
      amount_stroops: '262100000',
      price_usd: '26.21',
      expires_at: new Date('2026-12-20T10:15:00Z'),
      destination: GENGHIS,
      asset_issuer: USDC,
    });
    orders.push(uuid);
    requests.push(r.id);
    records.push(horizonRecord(memo, '26.2100000'));
    // Noise between payments: no memo (held), never delivered.
    records.push(horizonRecord(null, '1.0000000'));
  }
  return { store, orders, requests, records, handedOver: [] };
}

/** One listener process on `w`, crashing per `plan`. Fulfilment marks the order touched, like a supplier call. */
function listener(w: World, plan: CrashPlan, clock: () => Date) {
  const onPaid = async (uuid: string) => {
    plan.step('ORDER_PAID:before');
    w.handedOver.push(uuid);
    w.store.touch(uuid);
    plan.step('ORDER_PAID:after');
  };
  return new PaymentReconciler(crashing(w.store, plan), settings, horizon(w.records), () => undefined, clock, onPaid);
}

function assertExactlyOnce(w: World) {
  for (let i = 0; i < w.orders.length; i++) {
    expect(w.store.order(w.orders[i]).status).toBe('paid');
    expect(w.store.request(w.requests[i]).state).toBe('paid');
    expect(w.handedOver.filter((u) => u === w.orders[i])).toHaveLength(1);
    expect(w.store.incomingRows().filter((r) => r.order_uuid === w.orders[i] && r.decision === 'attributed')).toHaveLength(1);
  }
  expect(w.store.incomingRows()).toHaveLength(w.records.length);
  expect(w.handedOver).toHaveLength(w.orders.length);
}

/** Runs the listener until a run completes, restarting it after every crash, then the sweep after its delay. */
async function runWithRestarts(w: World, crashAt: number, pages = 1) {
  let now = T0;
  const clock = () => now;
  let restarts = 0;
  for (let attempt = 0; attempt < 50; attempt++) {
    const plan = new CrashPlan(attempt === 0 ? crashAt : 0);
    try {
      await listener(w, plan, clock).tick(pages);
      if (attempt > 0 || plan.calls < crashAt || crashAt === 0) break;
    } catch (e) {
      if (!(e instanceof Crash)) throw e;
      restarts++;
    }
  }
  // Later: the sweep hands over a release lost to the crash (a claim lost too).
  now = new Date(T0.getTime() + Math.max(RELEASE_RETRY_AFTER_MS, CLAIM_STALE_AFTER_MS) + 300_000);
  await listener(w, new CrashPlan(0), clock).tick(pages);
  return restarts;
}

describe('listener restart in the middle of a payment (deliverable 1.3, public test)', () => {
  it('without a crash: every order paid and handed over once', async () => {
    const w = world();
    await runWithRestarts(w, 0);
    assertExactlyOnce(w);
  });

  it('a crash at every single step, then a restart: nothing lost, nothing twice', async () => {
    // Count the steps of a clean run, then crash at each one of them in turn.
    const probe = world();
    const plan = new CrashPlan(0);
    await listener(probe, plan, () => T0).tick();
    const steps = plan.calls;
    expect(steps).toBeGreaterThan(40);
    // A failure inside the hand-over itself is caught by the listener (the
    // release stays due for the sweep), so the run goes on instead of stopping.
    const inHandOver = plan.names.filter((n) => n.startsWith('ORDER_PAID')).length;
    let crashed = 0;
    for (let at = 1; at <= steps; at++) {
      const w = world();
      crashed += await runWithRestarts(w, at);
      assertExactlyOnce(w);
    }
    expect(crashed).toBe(steps - inHandOver);
  });

  it('a payment that lands while the listener is down is caught up from the saved cursor', async () => {
    const w = world(2);
    const later = w.records.splice(2); // the second order's payment is not on chain yet
    await listener(w, new CrashPlan(0), () => T0).tick();
    expect(w.store.order(w.orders[1]).status).toBe('created');
    w.records.push(...later); // paid while the listener is stopped
    await listener(w, new CrashPlan(0), () => T0).tick();
    assertExactlyOnce(w);
  });

  it('the same payment from both sources (Horizon, then RPC after a restart) is recorded and released once', async () => {
    const w = world(1);
    await listener(w, new CrashPlan(0), () => T0).tick();
    const rec = w.records[0];
    const fromRpc: ObservedPayment = {
      operationId: rec.id,
      txHash: rec.transaction_hash,
      successful: true,
      type: 'payment',
      from: BUYER,
      to: GENGHIS,
      assetType: 'credit_alphanum4',
      assetCode: 'USDC',
      assetIssuer: USDC,
      amount: '26.2100000',
      memoType: 'text',
      memo: rec.transaction.memo,
      createdAt: rec.created_at,
      source: 'rpc',
    };
    const r = await listener(w, new CrashPlan(0), () => T0).process(fromRpc);
    expect(r).toEqual({ decision: null, paidOrder: null });
    assertExactlyOnce(w);
  });

  it('a release is never handed over again once a supplier was asked about the order', async () => {
    const w = world(1);
    let now = T0;
    // The hand-over reaches fulfilment, then the process dies before marking it released.
    const plan = new CrashPlan(0);
    const r = new PaymentReconciler(
      w.store,
      settings,
      horizon(w.records),
      () => undefined,
      () => now,
      async (uuid) => {
        w.handedOver.push(uuid);
        w.store.touch(uuid);
        plan.step('x');
        throw new Crash('after hand-over');
      },
    );
    await r.tick();
    // Fulfilment touched the order, so the sweep settles the due release
    // instead of handing it over again.
    expect(w.store.request(w.requests[0]).release_state).toBe('released');
    now = new Date(T0.getTime() + RELEASE_RETRY_AFTER_MS + 300_000);
    await listener(w, new CrashPlan(0), () => now).tick();
    expect(w.handedOver).toHaveLength(1);
  });

  it('a hand-over whose send timed out is not sent again while it may still arrive (Fable review of #429, M4)', async () => {
    const w = world(1);
    let now = T0;
    let sends = 0;
    // The send times out, but the event did reach fulfilment, which takes a while to start.
    const timedOut = new PaymentReconciler(w.store, settings, horizon(w.records), () => undefined, () => now, async (uuid) => {
      sends++;
      w.handedOver.push(uuid);
      throw new HandOverOutcomeUnknown('timeout');
    });
    await timedOut.tick();
    expect(w.store.request(w.requests[0]).release_state).toBe('releasing');
    // Past the due-retry delay, before the claim is stale: nothing is sent again.
    now = new Date(T0.getTime() + RELEASE_RETRY_AFTER_MS + 60_000);
    await listener(w, new CrashPlan(0), () => now).tick();
    expect(sends).toBe(1);
    expect(w.handedOver).toHaveLength(1);
    // Fulfilment started meanwhile: the stale claim is confirmed, not sent again.
    w.store.touch(w.orders[0]);
    now = new Date(T0.getTime() + CLAIM_STALE_AFTER_MS + 60_000);
    await listener(w, new CrashPlan(0), () => now).tick();
    expect(w.handedOver).toHaveLength(1);
    expect(w.store.request(w.requests[0]).release_state).toBe('released');
  });

  it('a hand-over claimed and never sent (crash) is sent once the claim is stale', async () => {
    const w = world(1);
    let now = T0;
    const r = new PaymentReconciler(w.store, settings, horizon(w.records), () => undefined, () => now, async () => {
      throw new HandOverOutcomeUnknown('process died before the send');
    });
    await r.tick();
    now = new Date(T0.getTime() + CLAIM_STALE_AFTER_MS + 60_000);
    await listener(w, new CrashPlan(0), () => now).tick();
    assertExactlyOnce(w);
    expect(w.store.request(w.requests[0]).release_state).toBe('released');
  });
});
