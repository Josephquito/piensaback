import {
  IsOptional,
  Matches,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

export class UpdateCustomerDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  name?: string;

  @IsOptional()
  @IsString()
  @MinLength(7)
  contact?: string;

  /** Nombre del perfil de WhatsApp (vacío = borrarlo) */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  whatsappName?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  /** Monto con hasta 2 decimales, ej. "5" o "-2.50" */
  @IsOptional()
  @IsString()
  @Matches(/^-?\d{1,10}(\.\d{1,2})?$/, {
    message: 'balance debe ser un monto válido (ej. 5.00)',
  })
  balance?: string;
}
