import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { CartModule } from '../cart/cart.module';
import { InventoryModule } from '../inventory/inventory.module';
import { AdminFulfilmentController } from './admin-fulfilment.controller';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { ShipmentsService } from './shipments.service';

@Module({
  imports: [CartModule, InventoryModule, AuditModule],
  controllers: [OrdersController, AdminFulfilmentController],
  // Exported for the payments module, which calls into the order
  // lifecycle on webhook verification.
  //
  // ShipmentsService is exported too, so the admin review queue can list
  // stalled parcels alongside the payment incidents without this module
  // needing to know that queue exists.
  providers: [OrdersService, ShipmentsService],
  exports: [OrdersService, ShipmentsService],
})
export class OrdersModule {}