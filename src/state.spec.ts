import { assertTransition, canTransition, isOpen, SPARROW_STATUS_FOR, STELLAR_ORDER_STATES, StellarOrderState } from './state';

describe('Stellar order state machine', () => {
  it('has the nine states of the architecture', () => {
    expect(STELLAR_ORDER_STATES).toEqual(['created', 'awaiting_payment', 'payment_seen', 'paid', 'fulfilled', 'expired', 'failed', 'refund_due', 'refunded']);
  });
  it('follows the happy path', () => {
    const path: StellarOrderState[] = ['created', 'awaiting_payment', 'payment_seen', 'paid', 'fulfilled'];
    for (let i = 1; i < path.length; i++) expect(canTransition(path[i - 1], path[i])).toBe(true);
    expect(canTransition('awaiting_payment', 'paid')).toBe(true);
  });
  it('covers the failure paths', () => {
    expect(canTransition('awaiting_payment', 'expired')).toBe(true);
    expect(canTransition('payment_seen', 'refund_due')).toBe(true); // underpaid at expiry
    expect(canTransition('paid', 'refund_due')).toBe(true); // delivery failed after settlement
    expect(canTransition('refund_due', 'refunded')).toBe(true);
  });
  it('never moves out of a terminal state or backwards', () => {
    for (const t of ['fulfilled', 'expired', 'failed', 'refunded'] as StellarOrderState[]) {
      for (const s of STELLAR_ORDER_STATES) expect(canTransition(t, s)).toBe(false);
    }
    expect(canTransition('paid', 'awaiting_payment')).toBe(false);
    expect(canTransition('expired', 'paid')).toBe(false);
    expect(canTransition('refund_due', 'paid')).toBe(false);
    expect(() => assertTransition('expired', 'paid')).toThrow('Illegal');
  });
  it('accepts payment only while open', () => {
    expect(STELLAR_ORDER_STATES.filter(isOpen)).toEqual(['created', 'awaiting_payment', 'payment_seen']);
  });
  it('maps onto the existing order statuses without new enum values', () => {
    const allowed = new Set([null, 'created', 'pending', 'paid', 'failed']);
    for (const s of STELLAR_ORDER_STATES) expect(allowed.has(SPARROW_STATUS_FOR[s])).toBe(true);
    expect(SPARROW_STATUS_FOR.paid).toBe('paid');
    expect(SPARROW_STATUS_FOR.awaiting_payment).toBeNull();
    expect(SPARROW_STATUS_FOR.expired).toBeNull();
  });
});
