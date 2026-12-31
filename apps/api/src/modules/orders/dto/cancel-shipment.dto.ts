import { IsString, MaxLength, MinLength } from 'class-validator';

export class CancelShipmentDto {
  // Required, unlike most notes fields. Cancelling a parcel that was already
  // in transit drops the order back to PAID and puts it on the review queue,
  // and the next person to open that incident needs to know whether this was
  // "lost by the courier" or "packed the wrong thing".
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}
