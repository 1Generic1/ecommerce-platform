import { Module } from '@nestjs/common';
import { CartModule } from '../cart/cart.module';
import { OrdersModule } from '../orders/orders.module';
import { AdminReviewController } from './admin-review.controller';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { RefundsService } from './refunds.service';
import { PAYMENT_PROVIDER } from './providers/payment-provider';
import { PaystackProvider } from './providers/paystack.provider';

@Module({
  // CartModule because the webhook clears the purchased lines once an order
  // is paid. InventoryModule and AuditModule are global, so they need no
  // import here.
  imports: [OrdersModule, CartModule],
  // AdminReviewController is the operations queue. It reads from both
  // OrdersService and PaymentsService, which is why it lives in this module
  // rather than orders — orders importing payments would be circular.
  controllers: [PaymentsController, AdminReviewController],
  providers: [
    PaymentsService,
    RefundsService,
    PaystackProvider,
    // One gateway is wired as the active one. Adding Flutterwave means a
    // second provider class and a choice here — not a change to the service.
    { provide: PAYMENT_PROVIDER, useExisting: PaystackProvider },
  ],
  exports: [PaymentsService, RefundsService],
})
export class PaymentsModule {}