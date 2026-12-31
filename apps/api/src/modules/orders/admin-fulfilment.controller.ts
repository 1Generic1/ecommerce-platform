import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import type { AuthUser } from '../auth/types/auth-user';
import { CancelShipmentDto } from './dto/cancel-shipment.dto';
import { CreateShipmentDto } from './dto/create-shipment.dto';
import { ShipShipmentDto } from './dto/ship-shipment.dto';
import { OrdersService } from './orders.service';
import { ShipmentsService } from './shipments.service';

// Getting things out of the building.
//
// STAFF by default, unlike the review queue: packing and dispatch are
// warehouse work, and requiring an admin to click "handed to the courier"
// would mean either an admin in the warehouse or a shared admin login.
//
// Lives in the orders module rather than beside AdminReviewController,
// because fulfilment is order work and ShipmentsService is here. Two
// controllers sharing the 'admin' prefix is fine — Nest routes on the full
// path, and none of these collide with the review queue's.
@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.STAFF)
export class AdminFulfilmentController {
  constructor(
    private readonly orders: OrdersService,
    private readonly shipments: ShipmentsService,
  ) {}

  // What still needs packing, per line, with what is already allocated to a
  // parcel. The packing screen's whole question.
  @Get('orders/:id/unshipped')
  unshipped(@Param('id', ParseUUIDPipe) id: string) {
    return this.shipments.unshippedLines(id);
  }

  @Get('orders/:id/shipments')
  list(@Param('id', ParseUUIDPipe) id: string) {
    return this.shipments.listForOrder(id);
  }

  // Optional and informational: somebody has started packing. Nothing depends
  // on an order passing through PROCESSING, so this exists for the warehouse
  // board rather than for the state machine.
  @Patch('orders/:id/processing')
  processing(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.orders.startProcessing(id, user);
  }

  // Allocates lines to a new parcel. The parcel starts PENDING — packed and
  // spoken for, not yet gone — which is why a 201 here never moves the order
  // to SHIPPED.
  //
  // A 409 means either the order is in no state to ship or a line is already
  // fully allocated to other parcels; the message says which.
  @Post('orders/:id/shipments')
  create(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateShipmentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.shipments.createShipment(id, dto, user);
  }

  // The moment the parcel stops being ours. Rolls the order up to SHIPPED if
  // this was the last one still sitting in the packing area.
  @Post('shipments/:id/ship')
  ship(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ShipShipmentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.shipments.handToCarrier(id, dto, user);
  }

  // Set by a person. A carrier webhook would be a provider integration of its
  // own, with its own signature scheme and its own reconciler, and it is not
  // built — so this is somebody reading a tracking page and clicking.
  @Post('shipments/:id/deliver')
  deliver(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.shipments.markDelivered(id, user);
  }

  // ADMIN only, narrower than the class default, same as resolve-review and
  // the refund route. Cancelling a parcel that was already in transit releases
  // its lines, drops the order back to PAID and raises an incident — that is a
  // decision about an order that has gone wrong, not a dispatch action.
  //
  // Refused outright on a delivered order: that is a return, which means money
  // and possibly stock coming back, and none of it is built.
  @Post('shipments/:id/cancel')
  @Roles(Role.ADMIN)
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelShipmentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.shipments.cancelShipment(id, dto.reason, user);
  }
}
