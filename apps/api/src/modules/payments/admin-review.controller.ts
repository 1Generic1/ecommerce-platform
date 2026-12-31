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
import { OrdersService } from '../orders/orders.service';
import { RequestRefundDto } from './dto/request-refund.dto';
import { ResolveReviewDto } from './dto/resolve-review.dto';
import { PaymentsService } from './payments.service';
import { ShipmentsService } from '../orders/shipments.service';
import { RefundsService } from './refunds.service';

// The operations queue: everything that needs a person today.
//
// Lives in the payments module rather than orders because every entry on it
// is a payment incident, and payments already depends on orders in that
// direction. Putting it in orders would mean orders importing payments and a
// circular module reference.
@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.STAFF)
export class AdminReviewController {
  constructor(
    private readonly orders: OrdersService,
    private readonly payments: PaymentsService,
    private readonly refunds: RefundsService,
    // Exported by OrdersModule, which this module already imports for the
    // order lifecycle, so there is no new module wiring for this.
    private readonly shipments: ShipmentsService,
  ) {}

  // Six independent signals, deliberately on one route: the question being
  // asked is "what needs attention", and six endpoints would mean six
  // things to remember to check.
  //
  // flaggedOrders are incidents the system noticed as they happened. The
  // other five are swept from state, so they catch incidents that happened
  // while the process that would have flagged them was dead — which is
  // exactly when flags get lost.
  //
  // unmatchedReferences is the one that would otherwise be invisible
  // entirely: a signed event naming a reference we have no payment for is a
  // terminal processing outcome, so it gets processedAt and drops out of
  // stalledWebhooks, and with no payment row it cannot appear in
  // doublePaidOrders either.
  //
  // stuckRefunds is money owed to a customer that the gateway never resolved
  // either way. The refund reconciler asks about these every ten minutes, so
  // anything still here after a day means the gateway itself is sitting on it
  // and no amount of waiting will help.
  //
  // stuckShipments is the same shape for goods rather than money: a parcel
  // that has been in transit far longer than any courier's worst case. Nothing
  // is wrong with our data there — the parcel is the problem — so no
  // reconciler can clear it and only a person chasing the carrier can.
  @Get('orders/needs-review')
  async needsReview() {
    const [
      flaggedOrders,
      stalledWebhooks,
      doublePaidOrders,
      unmatchedReferences,
      stuckRefunds,
      stuckShipments,
    ] = await Promise.all([
      this.orders.listNeedsReview(),
      this.payments.findStalledWebhooks(),
      this.payments.findDoublePaidOrders(),
      this.payments.findUnmatchedWebhookReferences(),
      this.refunds.findStuckRefunds(),
      this.shipments.findStalledShipments(),
    ]);

    return {
      counts: {
        flaggedOrders: flaggedOrders.length,
        stalledWebhooks: stalledWebhooks.length,
        doublePaidOrders: doublePaidOrders.length,
        unmatchedReferences: unmatchedReferences.length,
        stuckRefunds: stuckRefunds.length,
        stuckShipments: stuckShipments.length,
      },
      flaggedOrders,
      stalledWebhooks,
      doublePaidOrders,
      unmatchedReferences,
      stuckRefunds,
      stuckShipments,
    };
  }

  // Issuing money back. ADMIN only, narrower than the class default, same as
  // resolve-review — and for a stronger reason: this one moves money out.
  //
  // The id is the PAYMENT's, not the order's. A refund goes against the
  // transaction that collected the money, and an order can carry more than
  // one successful payment — the double-payment case — in which case which
  // one is being returned is the whole question.
  //
  // Returns the Refund row with status PENDING. That is not a formality: the
  // gateway queues refunds and confirms them later over a webhook, so a 201
  // here means "accepted", never "returned". Anything reading this response
  // must not tell a customer their money is back.
  //
  // Restock is opt-in and lives in the body rather than being inferred from
  // the order. Only the person issuing the refund knows whether the goods are
  // actually in the building, and their id goes on the audit row beside the
  // lines they authorised.
  @Post('payments/:id/refund')
  @Roles(Role.ADMIN)
  refund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequestRefundDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.refunds.requestRefund(id, dto, user);
  }

  // Admin-only, narrower than the class default: clearing a money incident is
  // a decision, not a lookup. Same pattern as reconcile-prices.
  //
  // A 409 here means the order changed while the queue was open — reload and
  // look again, rather than closing an incident you never read.
  @Patch('orders/:id/resolve-review')
  @Roles(Role.ADMIN)
  resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveReviewDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.orders.resolveReview(id, user, dto.expectedReason, dto.note);
  }
}