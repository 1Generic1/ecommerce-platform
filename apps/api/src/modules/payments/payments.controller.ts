import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { InitiatePaymentDto } from './dto/initiate-payment.dto';
import { PaymentsService } from './payments.service';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  // Guests must be able to pay, so the guard is optional and the service
  // authorizes per order. Applied per route rather than on the class, so the
  // webhook never runs an auth guard it has no credentials for.
  //
  // No @Idempotent() here: a repeat attempt mints a fresh reference by
  // design, because Paystack rejects a reference it has already seen.
  @Post('initiate')
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  initiate(
    @CurrentUser('id') userId: string | undefined,
    @Body() dto: InitiatePaymentDto,
  ) {
    return this.payments.initiate({ userId }, dto.orderId);
  }

  // Deliberately exempt from the global throttle. Every delivery arrives from
  // a handful of gateway IPs, so a busy few minutes looks exactly like an
  // attack; a 429 here would delay settlements and, for events the gateway
  // eventually gives up on, lose them. The signature is the gate.
  //
  // The body is read raw and never typed as a DTO, so the global
  // ValidationPipe skips it. A DTO class here would make
  // forbidNonWhitelisted reject every payload the gateway adds a field to —
  // and a rejected webhook is retried for hours.
  @Post('webhook/paystack')
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  paystackWebhook(@Req() req: RawBodyRequest<Request>) {
    return this.payments.handleWebhook(
      req.rawBody,
      req.headers['x-paystack-signature'] as string | undefined,
    );
  }
}