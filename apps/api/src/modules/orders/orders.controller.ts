import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CartSession } from '../../common/decorators/cart-session.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Idempotent } from '../../common/decorators/idempotent.decorator';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { CheckoutDto } from './dto/checkout.dto';
import { OrdersService } from './orders.service';

// Checkout serves guests and signed-in users from one path, so the guard is
// optional, as on the cart. The two read routes need a real user; that is
// checked here rather than with a second guard, so the optional guard above
// is not run twice.
@Controller('orders')
@UseGuards(OptionalJwtAuthGuard)
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  // Tighter than the global limit. Checkout writes stock reservations and
  // burns order numbers, so it is worth more than it looks.
  @Post('checkout')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Idempotent()
  checkout(
    @CurrentUser('id') userId: string | undefined,
    @CartSession() sessionId: string | undefined,
    @Body() dto: CheckoutDto,
  ) {
    return this.orders.checkout({ userId, sessionId }, dto);
  }

  @Get()
  list(@CurrentUser('id') userId: string | undefined) {
    return this.orders.list(this.requireUser(userId));
  }

  // A guest has no way to prove an order is theirs from the id alone.
  // Guest order lookup needs orderNumber plus email, which is a separate
  // route and does not exist yet.
  @Get(':id')
  findOne(
    @CurrentUser('id') userId: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.orders.findOne(this.requireUser(userId), id);
  }

  private requireUser(userId: string | undefined) {
    if (!userId) {
      throw new UnauthorizedException('Sign in to view your orders');
    }
    return userId;
  }
}
