import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  IsUrl,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class ShipmentLineDto {
  // The ORDER ITEM's id, not the variant's. A parcel carries lines of this
  // order, and the same variant can appear on two lines at different prices.
  @IsUUID('4')
  orderItemId!: string;

  // Whole units. IsInt as well as IsPositive, because 1.5 is positive.
  @IsInt()
  @IsPositive()
  quantity!: number;
}

export class CreateShipmentDto {
  // At least one line. A parcel with nothing in it is a mistake, not an
  // empty parcel, and ShipmentsService refuses it too — this is the first of
  // the two checks, not the only one.
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ShipmentLineDto)
  lines!: ShipmentLineDto[];

  // Where the parcel left from, as free text. NOT a warehouse the system can
  // reserve against — inventory has no location at all.
  @IsOptional()
  @IsString()
  @MaxLength(120)
  origin?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  carrier?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  trackingNumber?: string;

  // https only. This ends up in an email and on a customer-facing page, so an
  // http link would be a downgrade someone else chose for us.
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(500)
  trackingUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
