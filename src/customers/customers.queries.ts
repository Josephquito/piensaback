import { Prisma } from '@prisma/client';
import {
  CustomerQueryDto,
  CustomerSortBy,
  CustomerStatusFilter,
  SortOrder,
} from './dto/customer-query.dto';
import { resolveCustomerStatusFromCounts } from './customer-status.util';

/**
 * SQL de alto rendimiento del módulo clientes (una sola consulta por operación).
 * Por qué SQL directo y no el ORM: ver docs/06-rendimiento.md (cada viaje a la BD cuesta
 * 150–200 ms; el ORM hacía 4–6 viajes por operación, el SQL directo 1).
 * Regla: TODO valor del usuario va como parámetro (${...}); solo se interpola texto de listas blancas.
 */

/** Columnas del cliente que se devuelven siempre (alias en camelCase). */
export const CUSTOMER_COLS = Prisma.sql`
  c.id, c.name, c.contact, c.origin::text AS "origin",
  c.legacy_source AS "legacySource", c.legacy_source_note AS "legacySourceNote",
  c.notes, c.whatsapp_name AS "whatsappName", c.balance,
  c.last_purchase_at AS "lastPurchaseAt", c.last_contact_at AS "lastContactAt",
  c.created_at AS "createdAt", c.updated_at AS "updatedAt"`;

/** Conteos de ventas por cliente (se calculan solo para las filas devueltas). */
export const SALES_COUNTS_LATERAL = Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE s.status = 'ACTIVE')::int AS activas,
           COUNT(*) FILTER (WHERE s.status = 'PAUSED')::int AS pausadas,
           COUNT(*) FILTER (WHERE s.status = 'EXPIRED')::int AS vencidas
      FROM streaming_sales s WHERE s.customer_id = c.id
  ) cnt ON true`;

const SORT_COLUMNS: Record<CustomerSortBy, string> = {
  [CustomerSortBy.NAME]: 'c.name',
  [CustomerSortBy.LAST_PURCHASE_AT]: 'c.last_purchase_at',
  [CustomerSortBy.LAST_CONTACT_AT]: 'c.last_contact_at',
  [CustomerSortBy.CREATED_AT]: 'c.created_at',
  [CustomerSortBy.BALANCE]: 'c.balance',
  [CustomerSortBy.ID]: 'c.id',
};

/** Escapa % _ \ para usar el texto del usuario dentro de LIKE/ILIKE. */
export const escapeLike = (v: string) => v.replace(/[\\%_]/g, (m) => `\\${m}`);

const EXISTS = (cond: string) =>
  Prisma.raw(
    `EXISTS (SELECT 1 FROM streaming_sales s WHERE s.customer_id = c.id AND ${cond})`,
  );
const NOT_EXISTS = (cond: string) =>
  Prisma.raw(
    `NOT EXISTS (SELECT 1 FROM streaming_sales s WHERE s.customer_id = c.id AND ${cond})`,
  );

function statusSql(status: CustomerStatusFilter): Prisma.Sql {
  const aFavor = `s.status IN ('ACTIVE','PAUSED')`;
  const vivas = `s.status IN ('ACTIVE','PAUSED','EXPIRED')`;
  switch (status) {
    case CustomerStatusFilter.PROSPECT:
      return Prisma.sql`${NOT_EXISTS('TRUE')}`;
    case CustomerStatusFilter.ACTIVE:
      return Prisma.sql`${EXISTS(aFavor)}`;
    case CustomerStatusFilter.IN_REPLACEMENT:
      return Prisma.sql`${EXISTS(`s.status = 'PAUSED'`)}`;
    case CustomerStatusFilter.EXPIRED:
      return Prisma.sql`${EXISTS(`s.status = 'EXPIRED'`)} AND ${NOT_EXISTS(aFavor)}`;
    case CustomerStatusFilter.INACTIVE:
      return Prisma.sql`${EXISTS('TRUE')} AND ${NOT_EXISTS(vivas)}`;
  }
}

/** WHERE del listado: empresa + búsqueda + estado. */
export function buildWhere(
  companyId: number,
  query: CustomerQueryDto,
): Prisma.Sql {
  const parts: Prisma.Sql[] = [Prisma.sql`c.company_id = ${companyId}`];
  const term = query.search?.trim();
  if (term) {
    const like = `%${escapeLike(term)}%`;
    const noSpaces = `%${escapeLike(term.replace(/\s+/g, ''))}%`;
    const digits = term.replace(/\D+/g, '');
    parts.push(
      Prisma.sql`(c.name ILIKE ${like} OR c.whatsapp_name ILIKE ${like} OR c.contact ILIKE ${noSpaces}${
        // "099 123 4567" encuentra "+593991234567" (últimos 9 dígitos)
        digits.length >= 7
          ? Prisma.sql` OR c.contact LIKE ${`%${digits.slice(-9)}%`}`
          : Prisma.empty
      })`,
    );
  }
  if (query.origin) parts.push(Prisma.sql`c.origin::text = ${query.origin}`);
  if (query.status) parts.push(statusSql(query.status));
  return Prisma.join(parts, ' AND ');
}

/** ORDER BY con lista blanca (nunca texto del usuario). Nulos al final; desempate por id. */
export function buildOrderBy(query: CustomerQueryDto): Prisma.Sql {
  const col = SORT_COLUMNS[query.sortBy ?? CustomerSortBy.NAME] ?? 'c.name';
  const dir =
    (query.sortOrder ?? SortOrder.ASC) === SortOrder.DESC ? 'DESC' : 'ASC';
  return Prisma.raw(`${col} ${dir} NULLS LAST, c.id ASC`);
}

export type FilaCliente = {
  id: number;
  name: string;
  contact: string;
  origin: 'MANUAL' | 'BOT';
  legacySource: string | null;
  legacySourceNote: string | null;
  notes: string | null;
  whatsappName: string | null;
  balance: Prisma.Decimal | null;
  lastPurchaseAt: Date | null;
  lastContactAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  total?: number;
  activas?: number;
  pausadas?: number;
  vencidas?: number;
};

/** Fila con conteos → objeto que devuelve el API (con estado calculado). */
export function conEstado(r: FilaCliente) {
  const { total = 0, activas = 0, pausadas = 0, vencidas = 0, ...cliente } = r;
  return {
    ...cliente,
    totalSales: total,
    ...resolveCustomerStatusFromCounts(total, { activas, pausadas, vencidas }),
  };
}
