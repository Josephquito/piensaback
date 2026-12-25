import { IsInt, IsOptional, IsString, Min, MinLength } from 'class-validator';

/**
 * Compra de una cuenta. Sin topes de perfiles/días/largo de textos A PROPÓSITO (una cuenta puede
 * tener 500 perfiles; el "email" puede ser un usuario). El corte lo calcula el back:
 * mandar `periodMonths` (meses de calendario) **o** `durationDays` (días exactos), solo uno.
 */
export class CreateStreamingAccountDto {
  @IsInt()
  platformId: number;

  @IsInt()
  supplierId: number;

  @IsString()
  @MinLength(1)
  email: string; // correo o usuario

  @IsString()
  @MinLength(1)
  password: string;

  @IsInt()
  @Min(1)
  profilesTotal: number;

  /** Meses de calendario (16-feb + 1 mes = 16-mar). Excluyente con `durationDays`. */
  @IsOptional()
  @IsInt()
  @Min(1)
  periodMonths?: number;

  /** Días exactos (30, 180, 35…). Excluyente con `periodMonths`. */
  @IsOptional()
  @IsInt()
  @Min(1)
  durationDays?: number;

  @IsString()
  purchaseDate: string; // AAAA-MM-DD

  @IsString()
  totalCost: string; // decimal como texto

  @IsOptional()
  @IsString()
  notes?: string;
}
