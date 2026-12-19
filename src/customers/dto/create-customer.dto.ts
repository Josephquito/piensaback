import { IsOptional, Matches, IsString, MinLength } from 'class-validator';

/**
 * Crear un cliente a mano: solo nombre y número.
 * El origen (MANUAL) lo asigna el sistema; el nombre de WhatsApp se agrega después editando.
 */
export class CreateCustomerDto {
  @IsString()
  @MinLength(2)
  name: string;

  @IsString()
  @MinLength(7)
  contact: string;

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
