import { IsInt, IsOptional, IsString, Min, MinLength } from 'class-validator';

/**
 * Editar los DATOS de una cuenta (sin costo). Todo es opcional; solo se cambia lo que se envía.
 *
 * Período (igual que en la compra): `periodMonths` (meses de calendario) O `durationDays` (días exactos),
 * solo uno. Si se cambia la fecha de compra sin indicar período, se conservan los mismos días.
 * La fecha de corte NUNCA se envía: la calcula el back.
 *
 * No existen aquí (y se rechazan con 400): `cutoffDate`, `totalCost` (solo por el servicio de corrección
 * de costo), `profilesTotal` (solo por perfiles) y `status` (se cambia con inactivar/reactivar; pasa a
 * vencida/activa sola según la fecha de corte).
 *
 * Sin topes a propósito (decisión de producto): el "email" puede ser un usuario, sin largo máximo.
 */
export class UpdateStreamingAccountDto {
  @IsOptional()
  @IsInt()
  platformId?: number;

  @IsOptional()
  @IsInt()
  supplierId?: number;

  @IsOptional()
  @IsString()
  @MinLength(1)
  email?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  password?: string;

  @IsOptional()
  @IsString()
  purchaseDate?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  periodMonths?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  durationDays?: number;

  /** `null` o vacío borra las notas */
  @IsOptional()
  @IsString()
  notes?: string | null;
}
