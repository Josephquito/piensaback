import { IsInt, IsOptional, IsString, Min, MinLength } from 'class-validator';

/**
 * Renovar una cuenta = "se compró un período más" (misma cuenta, mismo correo, clave y proveedor).
 * Solo cambian el costo y cuántos días se suman. El corte lo calcula el back:
 *   inicio = el corte actual de la cuenta (o la fecha de compra si ya estaba vencida) + el período.
 * Período: `periodMonths` (meses de calendario) O `durationDays` (días exactos), solo uno.
 * `purchaseDate` es cuándo se compró (por defecto hoy); no mueve el corte si la cuenta sigue vigente.
 */
export class RenewAccountDto {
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

  /** Costo de ESTA renovación (no el acumulado). 0 permitido. */
  @IsString()
  @MinLength(1)
  totalCost: string;
}
