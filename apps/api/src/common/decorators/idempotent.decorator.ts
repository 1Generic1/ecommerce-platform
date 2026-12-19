import { SetMetadata } from '@nestjs/common';

export const IDEMPOTENT_KEY = 'idempotent';

// Marks a route as requiring an Idempotency-Key header. Put it on any write
// that must not happen twice — checkout above all.
export const Idempotent = () => SetMetadata(IDEMPOTENT_KEY, true);
