import {
  BadRequestException,
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { catchError, from, Observable, switchMap, tap, throwError } from 'rxjs';
import { PrismaService } from '../../prisma/prisma.service';
import { IDEMPOTENT_KEY } from '../decorators/idempotent.decorator';

const HEADER = 'idempotency-key';

// Key order must not change the hash: a client that builds its body
// conditionally can serialise the same request two ways, and that would
// otherwise read as "same key, different body" and be rejected.
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(obj)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonical(obj[k]))
      .join(',') +
    '}'
  );
}

// Distinguishes "run the handler" (null) from "replay this" — a stored
// response can legitimately be null, so a bare value cannot carry both.
type Claim = { replay: unknown } | null;

// Replays the stored response when a request carrying an Idempotency-Key has
// already been handled, so a retry cannot repeat the work.
//
// The row is inserted BEFORE the handler runs. That ordering is the whole
// mechanism: two simultaneous requests with the same key collide on the
// primary key, and the loser is told the first is in progress rather than
// both proceeding. A check-then-insert would leave exactly the window this
// exists to close.
//
// Runs after guards, so request.user is already populated.
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  // How long an in-progress key is believed before a later request may take
  // it over. Must comfortably exceed the slowest legitimate handler — a
  // checkout that calls a payment gateway — because taking over a key that
  // is genuinely still running would let the work happen twice.
  private static readonly STALE_AFTER_MS = 60_000;

  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const required = this.reflector.getAllAndOverride<boolean | undefined>(
      IDEMPOTENT_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!required) {
      return next.handle();
    }

    const request = context.switchToHttp().getRequest();
    const key = request.headers[HEADER] as string | undefined;

    if (!key || key.length < 16 || key.length > 200) {
      throw new BadRequestException(
        'This request requires an Idempotency-Key header of 16 to 200 characters',
      );
    }

    const endpoint = `${request.method} ${request.route?.path ?? request.url}`;
    const requestHash = createHash('sha256')
      .update(canonical(request.body ?? {}))
      .digest('hex');
    const userId = request.user?.id ?? null;

    return from(this.claim(key, endpoint, requestHash, userId)).pipe(
      switchMap((claimed) => {
        if (claimed) {
          // Returning the stored body gives the caller the same answer it
          // would have had, which is the point: a retry is not an error.
          return from([claimed.replay]);
        }

        return next.handle().pipe(
          tap((body) => {
            void this.complete(key, body);
          }),
          catchError((err) => {
            // The handler failed, so nothing happened and the key must not
            // pin that failure. Releasing it lets an honest retry through.
            void this.release(key);
            return throwError(() => err);
          }),
        );
      }),
    );
  }

  private async claim(
    key: string,
    endpoint: string,
    requestHash: string,
    userId: string | null,
  ): Promise<Claim> {
    // Two attempts, because the row can legitimately vanish between the
    // failed insert and the read: the first request may have errored and
    // released its key in that gap. Bounded rather than recursive.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.prisma.idempotencyKey.create({
          data: { key, endpoint, requestHash, userId, statusCode: 0 },
        });
        return null;
      } catch (error) {
        if (
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          error.code !== 'P2002'
        ) {
          throw error;
        }
      }

      const existing = await this.prisma.idempotencyKey.findUnique({
        where: { key },
      });

      if (!existing) {
        // Released while we were looking. Try to claim it ourselves.
        continue;
      }

      // These two catch client bugs rather than attacks: a shared request id
      // reused across endpoints would otherwise replay one call's response
      // to a different one.
      if (existing.endpoint !== endpoint) {
        throw new ConflictException(
          'This Idempotency-Key was already used for a different endpoint',
        );
      }

      if (existing.userId !== userId) {
        throw new ConflictException(
          'This Idempotency-Key belongs to a different caller',
        );
      }

      // A key reused with a different body is a client bug, not a retry.
      // Replaying the first response would answer a question nobody asked.
      if (existing.requestHash !== requestHash) {
        throw new ConflictException(
          'This Idempotency-Key was already used with a different request body',
        );
      }

      if (existing.statusCode === 0) {
        const cutoff = new Date(Date.now() - IdempotencyInterceptor.STALE_AFTER_MS);

        if (existing.createdAt > cutoff) {
          this.logger.warn(`Idempotency key ${key} is still in progress`);
          throw new ConflictException(
            'An identical request is already being processed',
          );
        }

        // Abandoned — the original handler died without completing or
        // releasing. Take it over, but guard the takeover in the WHERE
        // clause so that two retries arriving together cannot both win.
        const taken = await this.prisma.idempotencyKey.updateMany({
          where: { key, statusCode: 0, createdAt: { lt: cutoff } },
          data: { createdAt: new Date() },
        });

        if (taken.count === 1) {
          this.logger.warn(
            `Took over abandoned idempotency key ${key} (stale for over ${
              IdempotencyInterceptor.STALE_AFTER_MS / 1000
            }s)`,
          );
          return null;
        }

        throw new ConflictException(
          'An identical request is already being processed',
        );
      }

      this.logger.log(`Replaying stored response for idempotency key ${key}`);
      return { replay: existing.response };
    }

    throw new ConflictException(
      'Could not claim this Idempotency-Key — please retry',
    );
  }

  private async complete(key: string, body: unknown) {
    try {
      await this.prisma.idempotencyKey.update({
        where: { key },
        data: {
          statusCode: 200,
          response: (body ?? null) as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      // The work succeeded; only the record of it failed. Log rather than
      // fail the response, and accept that a retry would redo the work.
      this.logger.error(
        `Failed to record idempotency key ${key}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async release(key: string) {
    try {
      await this.prisma.idempotencyKey.delete({ where: { key } });
    } catch {
      // Already gone, or never stored. Nothing to do.
    }
  }
}
