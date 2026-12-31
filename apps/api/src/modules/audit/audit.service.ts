import { Injectable, Logger } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

// Stored as plain strings in the database, so adding an action is one line
// here and no migration. Typed so a typo fails to compile rather than
// silently writing a row nobody will ever find by querying.
export type AuditAction =
  | 'product.publish'
  | 'product.unpublish'
  | 'variant.price_change'
  | 'variant.activate'
  | 'variant.deactivate'
  | 'stock.update'
  | 'category.create'
  | 'category.update'
  | 'order.create'
  | 'order.expire'
  | 'order.pay'
  // Somebody started packing. Informational only: nothing in the system
  // depends on an order passing through PROCESSING, and markShipped accepts
  // PAID and PROCESSING alike.
  | 'order.processing'
  // Raised by the payment incident paths, cleared by an admin. Both are kept
  // forever: the pair is the only record of what went wrong with someone's
  // money and who decided it was dealt with.
  | 'order.flag_review'
  | 'order.review_resolved'
  // The refund trail. request and settle are separate entries on purpose:
  // one records who decided to return money, the other records the gateway
  // confirming it, and they can be hours apart or never meet. A single
  // "refunded" action would lose which of the two actually happened.
  | 'refund.request'
  | 'refund.settle'
  | 'refund.fail'
  // The fulfilment trail, recorded against the ORDER like refunds are, with
  // the shipment number and its lines in `after`. Somebody chasing a late
  // parcel starts from the order; they do not have a shipment id.
  //
  // ship and deliver are separate from create for the same reason request and
  // settle are: a parcel is packed on Monday, handed over on Tuesday and
  // delivered on Friday, and which of those has happened is the entire
  // question when a customer asks where their things are.
  | 'shipment.create'
  | 'shipment.ship'
  | 'shipment.deliver'
  | 'shipment.cancel';

export type AuditEntityType = 'Product' | 'ProductVariant' | 'Category' | 'Order';

export interface AuditEntry {
  actorId?: string | null;
  actorEmail?: string | null;
  actorRole?: Role | null;
  action: AuditAction;
  entityType: AuditEntityType;
  entityId: string;
  before?: unknown;
  after?: unknown;
  ipAddress?: string | null;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  // Contract: this method NEVER throws. Audit failures are logged, not
  // propagated, so a failed audit write cannot roll back or block the
  // business operation it describes. Callers must not wrap it in try/catch.
  //
  // A failure is logged at error level, since a silent gap in the trail is
  // worse than a noisy one. Nothing watches that log stream yet — see the
  // deployment checklist in docs/inventory-invariants.md.
  //
  // before/after are assumed JSON-safe. In practice they come from DTO
  // fields (already JSON) or Prisma reads (JSON-safe), so the cast holds.
  // A future caller passing a Date or class instance would fail at
  // serialization time.
  //
  // Pass tx to record inside an existing transaction, when the audit entry
  // should disappear along with a rolled-back operation.
  async record(
    entry: AuditEntry,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.prisma;

    try {
      await client.auditLog.create({
        data: {
          actorId: entry.actorId ?? null,
          actorEmail: entry.actorEmail ?? null,
          actorRole: entry.actorRole ?? null,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId,
          before: (entry.before ?? null) as Prisma.InputJsonValue,
          after: (entry.after ?? null) as Prisma.InputJsonValue,
          ipAddress: entry.ipAddress ?? null,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to write audit entry ${entry.action} on ${entry.entityType}:${entry.entityId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  // Returns the most recent entries only. Add cursor pagination when the
  // admin dashboard needs to page through long histories.
  async findForEntity(
    entityType: AuditEntityType,
    entityId: string,
    limit = 50,
  ) {
    return this.prisma.auditLog.findMany({
      where: { entityType, entityId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }
}