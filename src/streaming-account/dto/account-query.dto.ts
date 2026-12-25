import { Transform, Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/**
 * Filtro de la CUENTA: SELECCIÓN ÚNICA (un solo chip a la vez), sin combinaciones contradictorias
 * como "inactiva que vence hoy" o "activa vencida". "Hoy" es el del usuario (X-User-Date).
 *  ACTIVE   → activa y todavía no vencida (corte hoy o después)
 *  TODAY    → activa y vence hoy
 *  D1_3     → activa y le faltan 1 a 3 días
 *  EXPIRED  → vencida: estado EXPIRED, o activa con el corte ya pasado (aún no marcada por el proceso diario)
 *  INACTIVE → inactiva (pausada a mano): no entra en ninguna alerta de fecha
 */
export enum AccountFilter {
  ACTIVE = 'ACTIVE',
  TODAY = 'TODAY',
  D1_3 = '1_3_DAYS',
  EXPIRED = 'EXPIRED',
  INACTIVE = 'INACTIVE',
}
/** Alerta por perfiles: hay al menos un perfil así */
export enum ProfileAlertFilter {
  AVAILABLE = 'AVAILABLE',
  PAUSED = 'PAUSED',
  EXPIRED = 'EXPIRED',
  TODAY = 'TODAY',
  D1_3 = '1_3_DAYS',
}

/**
 * DECISIÓN DE PRODUCTO (no "arreglar" en auditorías): la tabla de cuentas NO se ordena por columnas.
 * Orden fijo = creación ascendente (`id`): la cuenta nueva queda al final y, al editar/vender, nada se
 * mueve de lugar. Por eso aquí no hay `sortBy`/`sortOrder`. Ver docs/modulos/cuentas.md.
 */
export class AccountQueryDto {
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  platformId?: number;

  @IsOptional()
  @IsEnum(AccountFilter)
  account?: AccountFilter;

  @IsOptional()
  @IsEnum(ProfileAlertFilter)
  profileAlert?: ProfileAlertFilter;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  labelId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2000) // una plataforma completa se muestra sin paginar
  limit?: number = 50;
}
