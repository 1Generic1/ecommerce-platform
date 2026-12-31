import { IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';

// Every field optional, and an omitted field leaves the stored value alone
// rather than blanking it: a parcel whose label was printed at pack time
// already carries its tracking number, and handing it over must not erase it.
export class ShipShipmentDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  carrier?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  trackingNumber?: string;

  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(500)
  trackingUrl?: string;
}
