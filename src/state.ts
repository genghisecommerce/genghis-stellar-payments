/**
 * The Stellar payment state machine of one order (ARCHITECTURE.md section 13).
 * Closed transition table: any move not listed here throws.
 */
export const STELLAR_ORDER_STATES = [
  'created',
  'awaiting_payment',
  'payment_seen',
  'paid',
  'fulfilled',
  'expired',
  'failed',
  'refund_due',
  'refunded',
] as const;

export type StellarOrderState = (typeof STELLAR_ORDER_STATES)[number];

const NEXT: Record<StellarOrderState, readonly StellarOrderState[]> = {
  created: ['awaiting_payment', 'expired', 'failed'],
  awaiting_payment: ['payment_seen', 'paid', 'expired', 'failed'],
  // A payment is tied to the order but not enough yet (underpaid), or still checked.
  payment_seen: ['paid', 'refund_due', 'failed'],
  // Delivery failure after settlement moves to refund_due.
  paid: ['fulfilled', 'refund_due'],
  fulfilled: [],
  expired: [],
  failed: [],
  refund_due: ['refunded'],
  refunded: [],
};

/** States in which the order still accepts its payment. */
export const OPEN_STATES: readonly StellarOrderState[] = ['created', 'awaiting_payment', 'payment_seen'];

export function isStellarOrderState(s: unknown): s is StellarOrderState {
  return typeof s === 'string' && (STELLAR_ORDER_STATES as readonly string[]).includes(s);
}

export function canTransition(from: StellarOrderState, to: StellarOrderState): boolean {
  return NEXT[from]?.includes(to) ?? false;
}

export function assertTransition(from: StellarOrderState, to: StellarOrderState): void {
  if (!canTransition(from, to)) throw new Error(`Illegal Stellar order transition ${from} -> ${to}`);
}

export function isOpen(s: StellarOrderState): boolean {
  return OPEN_STATES.includes(s);
}

/**
 * The existing Sparrow order status (enum sparrow.order_status) each Stellar
 * state maps onto. `null` = leave domain_orders.status untouched, exactly as
 * the NOWPayments path does for waiting / expired.
 */
export type SparrowOrderStatus = 'created' | 'pending' | 'paid' | 'failed';

export const SPARROW_STATUS_FOR: Record<StellarOrderState, SparrowOrderStatus | null> = {
  created: null,
  awaiting_payment: null,
  payment_seen: 'pending',
  paid: 'paid',
  fulfilled: null, // derived from the order lines, as today
  expired: null,
  failed: 'failed',
  refund_due: null,
  refunded: 'failed',
};
