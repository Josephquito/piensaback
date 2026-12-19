// src/customers/dto/from-bot-customer.dto.ts
import { IsString, IsNotEmpty, IsOptional, MaxLength } from 'class-validator';

export class FromBotCustomerDto {
  /** Nombre del perfil de WhatsApp (opcional: no todos lo tienen; uno vacío nunca borra el guardado) */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsString()
  @IsNotEmpty()
  contact: string;
}
