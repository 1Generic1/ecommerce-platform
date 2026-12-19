import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class RestockLineDto {
  @IsUUID('4')
  variantId!: string;

  // Whole units. IsInt as well as IsPositive, because 1.5 is positive.
  @IsInt()
  @IsPositive()
  quantity!: number;
}

export class RequestRefundDto {
  // Omit to refund everything still refundable on the payment. In minor
  // units — kobo — like every other amount in this codebase.
  @IsOptional()
  @IsInt()
  @IsPositive()
  amountMinor?: number;

  // Why. Kept on the gateway's own record and on the audit row.
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  // Which units are coming back into stock.
  //
  // OMITTING THIS MEANS NO RESTOCK, and that is the safe default on purpose.
  // A refund says money went back; it says nothing about whether goods did.
  // The person issuing the refund is the one who knows whether the item is in
  // the building, so they state it and it goes on the audit row with their id.
  //
  // Capped at 50 lines: an order with more than that many distinct variants is
  // not a thing this storefront produces, and an unbounded array here is a
  // loop over inventory writes.
  //
  // The global pipe runs whitelist + forbidNonWhitelisted, so an unknown key
  // inside a restock line is a 400 rather than something that reaches
  // restockLines and sits in the database forever. RefundsService.
  // validateRestock() relies on that: it checks quantities and ownership, not
  // that variantId is a string.
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => RestockLineDto)
  restock?: RestockLineDto[];
}
