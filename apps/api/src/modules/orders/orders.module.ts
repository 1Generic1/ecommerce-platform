import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { CartModule } from '../cart/cart.module';
import { InventoryModule } from '../inventory/inventory.module';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

@Module({
  imports: [CartModule, InventoryModule, AuditModule],
  controllers: [OrdersController],
  // Exported for the payments module, which calls into the order
  // lifecycle on webhook verification.
  providers: [OrdersService],
  exports: [OrdersService],
})
export class OrdersModule {}
