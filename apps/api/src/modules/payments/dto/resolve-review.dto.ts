import {
  IsDefined,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

export class ResolveReviewDto {
  // The reason the admin actually saw in the queue, echoed back. Required, not
  // optional: an optional concurrency guard is one a caller forgets, and then
  // the protection exists only on paper.
  //
  // Typed as a plain string rather than the ReviewReason union so an order
  // flagged by an older build, with a reason since renamed, can still be
  // cleared. The guard is the comparison, not the type.
  //
  // IsDefined is not redundant with IsString here: it is the one decorator
  // class-validator still applies when skipMissingProperties is on, so a
  // missing value cannot slip through as undefined and clear a flag nobody
  // read.
  @IsDefined()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  expectedReason!: string;

  // What was done about it — refunded, re-reserved, customer contacted. Kept
  // on the audit row, because "resolved" without a reason is not a record.
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
