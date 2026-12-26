import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PausedSalesQueryDto } from './dto/paused-sales-query.dto';

/**
 * Panel de ventas en pausa: todas las ventas PAUSED con la cuenta (aunque esté eliminada), el cliente y los días
 * que se le deben. Sirve para revisarlas una por una y cerrarlas con "vaciar perfil" (`POST :id/empty`).
 * Marca si el cliente ya tiene OTRA venta activa en la misma plataforma: casi siempre es un reemplazo en el que
 * se pasó al cliente a otra cuenta y la pausa vieja quedó sin cerrar.
 */
const OTHER_ACTIVE = Prisma.sql`EXISTS (
  SELECT 1 FROM streaming_sales x
   WHERE x.customer_id = s.customer_id AND x.platform_id = s.platform_id
     AND x.status = 'ACTIVE' AND x.id <> s.id)`;

@Injectable()
export class StreamingSalePausedService {
  constructor(private readonly prisma: PrismaService) {}

  async list(companyId: number, q: PausedSalesQueryDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;

    // filtros que valen para la lista y para los contadores por estado de cuenta
    const base: Prisma.Sql[] = [
      Prisma.sql`s.company_id = ${companyId}`,
      Prisma.sql`s.status = 'PAUSED'`,
    ];
    if (q.platformId) base.push(Prisma.sql`s.platform_id = ${q.platformId}`);
    if (q.replaced) base.push(OTHER_ACTIVE);
    if (q.search) {
      const like = `%${q.search.replace(/[\\%_]/g, '\\$&')}%`;
      base.push(
        Prisma.sql`(a.email ILIKE ${like} OR c.name ILIKE ${like} OR c.contact ILIKE ${like})`,
      );
    }
    const whereBase = Prisma.join(base, ' AND ');
    const whereList = q.accountStatus
      ? Prisma.sql`${whereBase} AND a.status = ${q.accountStatus}::"StreamingAccountStatus"`
      : whereBase;

    const FROM = Prisma.sql`
      FROM streaming_sales s
      JOIN streaming_accounts a ON a.id = s.account_id
      JOIN streaming_platforms p ON p.id = s.platform_id
      LEFT JOIN customers c ON c.id = s.customer_id
      LEFT JOIN account_profiles pr ON pr.id = s.profile_id`;

    const [items, totals, byStatus, replacedCount] = await Promise.all([
      this.prisma.$queryRaw<any[]>`
        SELECT s.id, s.account_id AS "accountId",
               regexp_replace(a.email, '^__deleted_[0-9]+__', '') AS "accountEmail",
               a.status::text AS "accountStatus",
               s.platform_id AS "platformId", p.name AS "platformName",
               c.id AS "customerId", c.name AS "customerName", c.contact AS "customerContact",
               COALESCE(pr.profile_no, s.profile_no_snapshot) AS "profileNo",
               s.paused_days_left AS "daysLeft", s.credit_amount::text AS credit,
               s.paused_at AS "pausedAt", s.cutoff_date AS "cutoffDate",
               s.sale_price::text AS "salePrice", s.days_assigned AS "daysAssigned",
               o.email AS "otherEmail", o.cutoff AS "otherCutoff", COALESCE(o.cnt, 0) AS "otherCount"
          ${FROM}
          LEFT JOIN LATERAL (
            SELECT regexp_replace(a2.email, '^__deleted_[0-9]+__', '') AS email,
                   to_char(x.cutoff_date, 'YYYY-MM-DD') AS cutoff,
                   COUNT(*) OVER ()::int AS cnt
              FROM streaming_sales x JOIN streaming_accounts a2 ON a2.id = x.account_id
             WHERE x.customer_id = s.customer_id AND x.platform_id = s.platform_id
               AND x.status = 'ACTIVE' AND x.id <> s.id
             ORDER BY x.cutoff_date DESC LIMIT 1) o ON true
         WHERE ${whereList}
         ORDER BY (a.status = 'DELETED') DESC, p.name, "accountEmail", "profileNo", s.id
         LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
      this.prisma.$queryRaw<{ n: number; days: number; credit: string }[]>`
        SELECT COUNT(*)::int AS n, COALESCE(SUM(s.paused_days_left), 0)::int AS days,
               COALESCE(SUM(s.credit_amount), 0)::text AS credit
          ${FROM} WHERE ${whereList}`,
      this.prisma.$queryRaw<{ status: string; n: number }[]>`
        SELECT a.status::text AS status, COUNT(*)::int AS n
          ${FROM} WHERE ${whereBase} GROUP BY 1`,
      this.prisma.$queryRaw<{ n: number }[]>`
        SELECT COUNT(*)::int AS n
          ${FROM} WHERE ${Prisma.join(
            [...base.filter((b) => b !== OTHER_ACTIVE), OTHER_ACTIVE],
            ' AND ',
          )}`,
    ]);

    const by: Record<string, number> = {};
    for (const r of byStatus) by[r.status] = r.n;

    return {
      page,
      limit,
      total: totals[0]?.n ?? 0,
      totalDays: totals[0]?.days ?? 0,
      totalCredit: totals[0]?.credit ?? '0',
      byAccountStatus: by,
      replacedCount: replacedCount[0]?.n ?? 0,
      items: items.map((r) => ({
        ...r,
        otherCount: Number(r.otherCount),
      })),
    };
  }
}
