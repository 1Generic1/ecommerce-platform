export const MAINTENANCE_QUEUE = 'maintenance';

export const ReservationExpiryJob = 'reservation-expiry';
export const InventoryReconcileJob = 'inventory-reconcile';
export const MinPriceReconcileJob = 'min-price-reconcile';

// Asks the gateway about attempts no webhook ever reported. The only thing
// in the system that can notice a charge whose webhook never arrived.
export const GatewayReconcileJob = 'gateway-reconcile';

// The same job for money going the other way: refunds the gateway accepted
// and then never resolved either way. Without it a refund the webhook path
// misses stays PENDING forever and the customer waits on money nothing is
// chasing.
//
// Every constant here that ends in `Job` must appear in SCHEDULES and in the
// processor's switch. maintenance.processor.spec.ts asserts both, because this
// one was written, tested and left unscheduled for a fortnight.
export const RefundReconcileJob = 'refund-reconcile';

// Recomputes order_items.shippedQuantity from the parcels that actually hold
// each line. The counterpart to inventory-reconcile, for the second
// denormalised counter in the system.
export const ShipmentReconcileJob = 'shipment-reconcile';