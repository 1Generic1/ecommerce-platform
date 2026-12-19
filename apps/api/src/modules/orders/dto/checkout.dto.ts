import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsEmail,
  IsNotEmptyObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { CreateAddressDto } from '../../users/dto/address.dto';

export class CheckoutDto {
  // A saved address. Signed-in callers only.
  @IsOptional()
  @IsUUID('4')
  addressId?: string;

  // A one-off delivery address. Any caller. Never saved to the account.
  @IsOptional()
  @IsNotEmptyObject()
  @ValidateNested()
  @Type(() => CreateAddressDto)
  shippingAddress?: CreateAddressDto;

  // Cart item ids, not variant ids. Omit to check out the whole cart.
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  itemIds?: string[];

  // Guests only. Ignored for signed-in callers, who use their account email.
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
