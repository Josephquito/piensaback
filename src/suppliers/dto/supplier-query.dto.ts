import { Transform } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/** Campos por los que se puede ordenar (lista blanca: solo estos llegan al SQL). */
export enum SupplierSortBy {
  NAME = 'name',
  LAST_PURCHASE_AT = 'lastPurchaseAt',
  ACTIVE_ACCOUNTS = 'activeAccounts',
  TOTAL_PURCHASED = 'totalPurchased',
  CREATED_AT = 'createdAt',
}

export enum SupplierSortOrder {
  ASC = 'asc',
  DESC = 'desc',
}

export class SupplierQueryDto {
  /** Busca en nombre y contacto */
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsEnum(SupplierSortBy)
  sortBy?: SupplierSortBy = SupplierSortBy.NAME;

  @IsOptional()
  @IsEnum(SupplierSortOrder)
  sortOrder?: SupplierSortOrder = SupplierSortOrder.ASC;

  @IsOptional()
  @Transform(({ value }) => parseInt(value, 10))
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Transform(({ value }) => parseInt(value, 10))
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number = 50;
}
