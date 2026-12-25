import { BadRequestException } from '@nestjs/common';

/**
 * Período de una cuenta comprada. El corte SIEMPRE lo calcula el back (nunca se confía en el del cliente).
 * Dos modos:
 *  - meses de calendario: 16-feb + 1 mes = 16-mar; 31-ene + 1 mes = 28-feb (se ajusta al último día del mes).
 *  - días exactos: 16-feb + 30 días = 18-mar.
 * `durationDays` queda guardado como los días REALES entre compra y corte (1 mes de febrero = 28),
 * de modo que el costo diario (`total ÷ perfiles ÷ días`) sea el real.
 * Todo en UTC, con fechas sin hora (medianoche UTC).
 */
const DAY_MS = 86_400_000;

/** 'YYYY-MM-DD' (o ISO con hora: se toma solo la fecha) → medianoche UTC. */
export function parseDayUTC(value: string, field: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? '').trim());
  if (!m) throw new BadRequestException(`${field} inválida (usa AAAA-MM-DD).`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  // rechaza 2026-02-31 (JS lo "corregiría" a marzo)
  if (
    d.getUTCFullYear() !== +m[1] ||
    d.getUTCMonth() !== +m[2] - 1 ||
    d.getUTCDate() !== +m[3]
  ) {
    throw new BadRequestException(`${field} inválida.`);
  }
  return d;
}

export function addDaysUTC(base: Date, days: number): Date {
  return new Date(base.getTime() + days * DAY_MS);
}

/** Suma meses de calendario; si el día no existe en el mes destino, usa el último día de ese mes. */
export function addMonthsUTC(base: Date, months: number): Date {
  const day = base.getUTCDate();
  const first = new Date(
    Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + months, 1),
  );
  const lastDay = new Date(
    Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0),
  ).getUTCDate();
  return new Date(
    Date.UTC(
      first.getUTCFullYear(),
      first.getUTCMonth(),
      Math.min(day, lastDay),
    ),
  );
}

export function resolvePeriod(
  purchase: Date,
  input: { periodMonths?: number; durationDays?: number },
): { cutoffDate: Date; durationDays: number } {
  const hasMonths = input.periodMonths !== undefined;
  const hasDays = input.durationDays !== undefined;
  if (hasMonths === hasDays) {
    throw new BadRequestException(
      'Indica el período: meses (periodMonths) o días exactos (durationDays), solo uno de los dos.',
    );
  }
  const cutoffDate = hasMonths
    ? addMonthsUTC(purchase, input.periodMonths!)
    : addDaysUTC(purchase, input.durationDays!);
  if (
    Number.isNaN(cutoffDate.getTime()) ||
    cutoffDate.getUTCFullYear() > 9999
  ) {
    throw new BadRequestException('El período es demasiado grande.');
  }
  return {
    cutoffDate,
    durationDays: Math.round(
      (cutoffDate.getTime() - purchase.getTime()) / DAY_MS,
    ),
  };
}
