import { IsInt, IsOptional, IsString, Min, MinLength } from 'class-validator';

/**
 * Corregir la ÚLTIMA renovación de una cuenta (se puso mal los días, el costo o la fecha de compra).
 * Todo es opcional, pero al menos un dato. Período: `periodMonths` O `durationDays`, solo uno; sin período se
 * conservan los días que ya tenía. El corte de la cuenta se recalcula desde el corte que tenía ANTES de esa renovación.
 */
export class CorrectRenewalDto {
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

  @IsOptional()
  @IsString()
  @MinLength(1)
  totalCost?: string;
}
