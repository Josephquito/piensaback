import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { limpiarContacto, limpiarNombre } from './create-supplier.dto';

export class UpdateSupplierDto {
  @IsOptional()
  @Transform(limpiarNombre)
  @IsString()
  @MinLength(2, { message: 'El nombre debe tener al menos 2 caracteres.' })
  @MaxLength(80, { message: 'El nombre admite máximo 80 caracteres.' })
  name?: string;

  @IsOptional()
  @Transform(limpiarContacto)
  @IsString()
  @MinLength(7, { message: 'El contacto debe tener al menos 7 caracteres.' })
  @MaxLength(40, { message: 'El contacto admite máximo 40 caracteres.' })
  contact?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'Las notas admiten máximo 2000 caracteres.' })
  notes?: string;
}
