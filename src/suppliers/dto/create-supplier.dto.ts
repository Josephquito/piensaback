import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/** Quita espacios de los extremos y colapsa los repetidos: "  Juan   Pérez " → "Juan Pérez". */
const limpiarNombre = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value;

/** El contacto (WhatsApp) se guarda sin ningún espacio: "+593 99 123 4567" → "+593991234567". */
const limpiarContacto = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/\s+/g, '') : value;

export class CreateSupplierDto {
  @Transform(limpiarNombre)
  @IsString()
  @MinLength(2, { message: 'El nombre debe tener al menos 2 caracteres.' })
  @MaxLength(80, { message: 'El nombre admite máximo 80 caracteres.' })
  name: string;

  @Transform(limpiarContacto)
  @IsString()
  @MinLength(7, { message: 'El contacto debe tener al menos 7 caracteres.' })
  @MaxLength(40, { message: 'El contacto admite máximo 40 caracteres.' })
  contact: string; // número WhatsApp

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'Las notas admiten máximo 2000 caracteres.' })
  notes?: string;
}

export { limpiarNombre, limpiarContacto };
