import { IsNotEmpty, IsOptional, IsString, MinLength } from 'class-validator';

export class ImportCustomerRowDto {
  @IsNotEmpty()
  @IsString()
  @MinLength(2)
  name: string;

  @IsNotEmpty()
  @IsString()
  @MinLength(7)
  contact: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  balance?: string;
}
