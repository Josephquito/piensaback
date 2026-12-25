// dto/update-streaming-platform.dto.ts
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { normalizePlatformName } from '../platform-name.util';

export class UpdateStreamingPlatformDto {
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? normalizePlatformName(value) : value,
  )
  @IsString()
  @MinLength(2, { message: 'El nombre debe tener al menos 2 caracteres.' })
  @MaxLength(60, { message: 'El nombre admite máximo 60 caracteres.' })
  name?: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}
