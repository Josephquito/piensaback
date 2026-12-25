import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { GraveyardQueryDto } from './dto/graveyard-query.dto';

/**
 * Cementerio: todas las cuentas eliminadas (status DELETED) con su información.
 * La eliminación no guarda fecha propia: una cuenta eliminada no se puede editar, así que
 * `updated_at` es el momento de la baja (igual que usa el historial de reactivaciones).
 * Si otra cuenta toma el mismo correo, el de la eliminada se renombra a `__deleted_<id>__correo` para liberarlo;
 * aquí se muestra siempre el original (la búsqueda por correo sigue funcionando: lo contiene).
 * Una cuenta que se vuelve a comprar sale del cementerio (se recicla y deja de estar DELETED).
 */
const TZ = 'America/Guayaquil';

@Injectable()
export class StreamingAccountGraveyardService {
  constructor(private readonly prisma: PrismaService) {}

  async list(companyId: number, q: GraveyardQueryDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;

    // Filtros que valen para la lista Y para los contadores por plataforma (menos la propia plataforma)
    const base: Prisma.Sql[] = [
      Prisma.sql`a.company_id = ${companyId}`,
      Prisma.sql`a.status = 'DELETED'`,
    ];
    if (q.search) {
      const like = `%${q.search.replace(/[\\%_]/g, '\\$&')}%`;
      base.push(Prisma.sql`a.email ILIKE ${like}`);
    }
    if (q.supplierId) base.push(Prisma.sql`a.supplier_id = ${q.supplierId}`);
    if (q.deletedFrom)
      base.push(
        Prisma.sql`(a.updated_at AT TIME ZONE 'UTC' AT TIME ZONE ${TZ})::date >= ${q.deletedFrom}::date`,
      );
    if (q.deletedTo)
      base.push(
        Prisma.sql`(a.updated_at AT TIME ZONE 'UTC' AT TIME ZONE ${TZ})::date <= ${q.deletedTo}::date`,
      );
    const whereBase = Prisma.join(base, ' AND ');
    const whereList = q.platformId
      ? Prisma.sql`${whereBase} AND a.platform_id = ${q.platformId}`
      : whereBase;

    const [items, total, byPlatform] = await Promise.all([
      this.prisma.$queryRaw<any[]>`
        SELECT a.id, regexp_replace(a.email, '^__deleted_[0-9]+__', '') AS email,
               a.platform_id AS "platformId", p.name AS "platformName",
               a.supplier_id AS "supplierId", s.name AS "supplierName",
               a.profiles_total AS "profilesTotal", a.duration_days AS "durationDays",
               a.purchase_date AS "purchaseDate", a.cutoff_date AS "cutoffDate",
               a.total_cost::text AS "totalCost", a.notes,
               a.created_at AS "createdAt", a.updated_at AS "deletedAt",
               (SELECT COUNT(*)::int FROM account_renewals r
                 WHERE r.account_id = a.id AND r.archived_at IS NULL) AS renewals,
               (SELECT COUNT(*)::int FROM streaming_sales x
                 WHERE x.account_id = a.id) AS sales,
               (SELECT COUNT(*)::int FROM account_reactivation_history h
                 WHERE h.account_id = a.id) AS reactivations
          FROM streaming_accounts a
          JOIN streaming_platforms p ON p.id = a.platform_id
          JOIN suppliers s ON s.id = a.supplier_id
         WHERE ${whereList}
         ORDER BY a.updated_at DESC, a.id DESC
         LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
      this.prisma.$queryRaw<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM streaming_accounts a WHERE ${whereList}`,
      this.prisma.$queryRaw<{ platformId: number; name: string; n: number }[]>`
        SELECT a.platform_id AS "platformId", p.name, COUNT(*)::int AS n
          FROM streaming_accounts a
          JOIN streaming_platforms p ON p.id = a.platform_id
         WHERE ${whereBase}
         GROUP BY a.platform_id, p.name
         ORDER BY n DESC, p.name`,
    ]);

    return {
      page,
      limit,
      total: total[0]?.n ?? 0,
      byPlatform: byPlatform.map((r) => ({
        platformId: r.platformId,
        name: r.name,
        count: r.n,
      })),
      items,
    };
  }
}
