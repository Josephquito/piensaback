import { Prisma, SaleStatus } from '@prisma/client';
import { CustomerStatusFilter } from './dto/customer-query.dto';

/** Estados de cliente (docs/00-modelo-de-negocio.md §2.5b). */
export type CustomerStatus =
  | 'PROSPECT' // nunca compró
  | 'ACTIVE' // tiene días a favor (ACTIVE o PAUSED por cuenta caída)
  | 'EXPIRED' // solo ventas vencidas (puede renovar)
  | 'INACTIVE'; // todo cerrado

export interface CustomerStatusInfo {
  customerStatus: CustomerStatus;
  /** Activo, pero con perfiles pausados esperando que se reactive el servicio. */
  inReplacement: boolean;
}

export function resolveCustomerStatus(
  totalSales: number,
  liveStatuses: SaleStatus[],
): CustomerStatusInfo {
  if (totalSales === 0)
    return { customerStatus: 'PROSPECT', inReplacement: false };
  const hasActive = liveStatuses.includes(SaleStatus.ACTIVE);
  const hasPaused = liveStatuses.includes(SaleStatus.PAUSED);
  if (hasActive || hasPaused)
    return { customerStatus: 'ACTIVE', inReplacement: hasPaused };
  if (liveStatuses.includes(SaleStatus.EXPIRED))
    return { customerStatus: 'EXPIRED', inReplacement: false };
  return { customerStatus: 'INACTIVE', inReplacement: false };
}

/** Igual que resolveCustomerStatus pero a partir de conteos (lo que devuelve el SQL del listado). */
export function resolveCustomerStatusFromCounts(
  total: number,
  c: { activas: number; pausadas: number; vencidas: number },
): CustomerStatusInfo {
  if (total === 0) return { customerStatus: 'PROSPECT', inReplacement: false };
  if (c.activas > 0 || c.pausadas > 0)
    return { customerStatus: 'ACTIVE', inReplacement: c.pausadas > 0 };
  if (c.vencidas > 0)
    return { customerStatus: 'EXPIRED', inReplacement: false };
  return { customerStatus: 'INACTIVE', inReplacement: false };
}

/** Ventas que cuentan como "con días a favor". */
const A_FAVOR = [SaleStatus.ACTIVE, SaleStatus.PAUSED];
const VIVAS = [SaleStatus.ACTIVE, SaleStatus.PAUSED, SaleStatus.EXPIRED];

/** Condición Prisma de cada filtro de estado (la usan listado y exportación). */
export function statusWhere(
  status: CustomerStatusFilter,
): Prisma.CustomerWhereInput {
  switch (status) {
    case CustomerStatusFilter.PROSPECT:
      return { sales: { none: {} } };
    case CustomerStatusFilter.ACTIVE:
      return { sales: { some: { status: { in: A_FAVOR } } } };
    case CustomerStatusFilter.IN_REPLACEMENT:
      return { sales: { some: { status: SaleStatus.PAUSED } } };
    case CustomerStatusFilter.EXPIRED:
      return {
        AND: [
          { sales: { some: { status: SaleStatus.EXPIRED } } },
          { sales: { none: { status: { in: A_FAVOR } } } },
        ],
      };
    case CustomerStatusFilter.INACTIVE:
      return {
        AND: [
          { sales: { some: {} } },
          { sales: { none: { status: { in: VIVAS } } } },
        ],
      };
  }
}

/** Estados de venta que necesitamos leer para derivar el estado del cliente. */
export const LIVE_SALE_STATUSES = VIVAS;
