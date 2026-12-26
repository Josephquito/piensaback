import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/** Estado de la CUENTA a la que pertenece la venta pausada */
export enum PausedAccountFilter {
  DELETED = 'DELETED',
  EXPIRED = 'EXPIRED',
  INACTIVE = 'INACTIVE',
  ACTIVE = 'ACTIVE',
}

/** Panel de ventas en pausa. Orden fijo: primero las de cuentas eliminadas, luego plataforma y cuenta. */
export class PausedSalesQueryDto {
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  search?: string;

  @IsOptional()
  @IsEnum(PausedAccountFilter)
  accountStatus?: PausedAccountFilter;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  platformId?: number;

  /** Solo las del cliente que ya tiene otra venta ACTIVA en la misma plataforma (probable reemplazo no cerrado) */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  replaced?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
