import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  KardexRefType,
  Prisma,
  StreamingAccountStatus,
  SaleStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { KardexService } from '../kardex/kardex.service';
import { postEntryDelta } from './account-entries.util';
import { CreateStreamingAccountDto } from './dto/create-streaming-account.dto';
import { parseDayUTC, resolvePeriod } from './account-period.util';
import {
  AccountFilter,
  AccountQueryDto,
  ProfileAlertFilter,
} from './dto/account-query.dto';

export const ACCOUNT_SELECT = {
  id: true,
  email: true,
  password: true,
  profilesTotal: true,
  durationDays: true,
  purchaseDate: true,
  cutoffDate: true,
  totalCost: true,
  notes: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  platform: { select: { id: true, name: true } },
  supplier: { select: { id: true, name: true } },
  profiles: {
    select: {
      id: true,
      profileNo: true,
      status: true,
      labelId: true,
      label: { select: { id: true, name: true, color: true } },
      sales: {
        where: {
          status: { in: ['ACTIVE', 'PAUSED', 'EXPIRED'] as SaleStatus[] },
        },
        select: {
          id: true,
          salePrice: true,
          saleDate: true,
          daysAssigned: true,
          cutoffDate: true,
          notes: true,
          status: true,
          renewalStatus: true,
          pausedAt: true,
          pausedDaysLeft: true,
          creditAmount: true,
          creditRefunded: true,
          customer: { select: { id: true, name: true, contact: true } },
        },
        orderBy: { createdAt: 'desc' as const },
        take: 1,
      },
    },
    orderBy: { profileNo: 'asc' as const },
  },
} as const;

/** Escapa % _ \\ para usar texto del usuario dentro de ILIKE. */
const escapeLike = (v: string) => v.replace(/[\\%_]/g, (m) => `\\${m}`);

export const DUPLICATE_ACCOUNT_MSG =
  'Ya existe una cuenta con ese correo/usuario en esta plataforma (activa, vencida o inactiva).';

/** Columnas planas (una fila por perfil) para armar la cuenta con `assemble`. */
const ACCOUNT_FLAT_COLS = Prisma.sql`
  a.id, a.email, a.password, a.profiles_total AS "profilesTotal", a.duration_days AS "durationDays",
  a.purchase_date AS "purchaseDate", a.cutoff_date AS "cutoffDate", a.total_cost::text AS "totalCost",
  a.notes, a.status::text AS status, a.created_at AS "createdAt", a.updated_at AS "updatedAt",
  pl.id AS "platformId", pl.name AS "platformName", su.id AS "supplierId", su.name AS "supplierName",
  pr.id AS "profileId", pr.profile_no AS "profileNo", pr.status::text AS "profileStatus",
  lb.id AS "labelId", lb.name AS "labelName", lb.color AS "labelColor"`;

@Injectable()
export class StreamingAccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly kardex: KardexService,
  ) {}

  // =========================
  // Helpers públicos
  // =========================
  parseDate(value: string, field: string): Date {
    const d = new Date(value);
    if (Number.isNaN(d.getTime()))
      throw new BadRequestException(`${field} inválida.`);
    return d;
  }

  parseDecimal(value: string, field: string): Prisma.Decimal {
    try {
      const dec = new Prisma.Decimal(value);
      if (dec.lessThan(0)) throw new Error('neg');
      return dec;
    } catch {
      throw new BadRequestException(`${field} inválido.`);
    }
  }

  calcDailyCost(
    totalCost: Prisma.Decimal,
    profilesTotal: number,
    durationDays: number,
  ): Prisma.Decimal {
    if (profilesTotal === 0 || durationDays === 0) return new Prisma.Decimal(0);
    return totalCost.div(profilesTotal).div(durationDays);
  }

  isExpired(cutoffDate: Date, today: Date): boolean {
    const cutoff = new Date(
      Date.UTC(
        cutoffDate.getUTCFullYear(),
        cutoffDate.getUTCMonth(),
        cutoffDate.getUTCDate(),
      ),
    );
    return today > cutoff;
  }

  daysRemainingByDate(cutoffDate: Date, today: Date): number {
    const cutoff = new Date(
      Date.UTC(
        cutoffDate.getUTCFullYear(),
        cutoffDate.getUTCMonth(),
        cutoffDate.getUTCDate(),
      ),
    );
    return Math.max(
      0,
      Math.ceil((cutoff.getTime() - today.getTime()) / (1000 * 60 * 60 * 24)),
    );
  }

  async findAndAssert(id: number, companyId: number) {
    const account = await this.prisma.streamingAccount.findFirst({
      where: { id, companyId },
      select: {
        id: true,
        companyId: true,
        platformId: true,
        supplierId: true,
        profilesTotal: true,
        durationDays: true,
        totalCost: true,
        status: true,
        email: true,
        password: true,
        purchaseDate: true,
        cutoffDate: true,
        notes: true,
      },
    });
    if (!account) throw new NotFoundException('Cuenta no encontrada.');
    return account;
  }

  // =========================
  // CREATE (compra de una cuenta)
  // =========================
  /**
   * Compra una cuenta. Qué hace, en una sola transacción:
   *  1. Calcula el corte (compra + meses de calendario, o + días exactos) y los días reales.
   *  2. Valida plataforma/proveedor de la empresa y busca una cuenta con el mismo email en la plataforma:
   *     - existe y NO está eliminada → 400.
   *     - existe y está ELIMINADA → se RECICLA (mismo id), dejando constancia en
   *       `account_reactivation_history` (qué tenía antes y qué tiene ahora). Solo si no tiene
   *       ventas vigentes (ACTIVE/PAUSED).
   *     - no existe → se crea con sus perfiles `AVAILABLE`.
   *  3. Kardex: entrada de `perfiles × díasRestantes` al costo diario (solo si quedan días).
   * Ya NO toca saldos (el histórico de compras del proveedor se calcula desde las cuentas).
   * Viajes a la base: 9 (nueva) / 11 (reciclada); unos 5 son del kardex (módulo aparte, aún sin tocar).
   */
  async create(
    dto: CreateStreamingAccountDto,
    companyId: number,
    today: Date,
    userId?: number,
  ) {
    const purchaseDate = parseDayUTC(dto.purchaseDate, 'purchaseDate');
    const { cutoffDate, durationDays } = resolvePeriod(purchaseDate, dto);
    const totalCost = this.parseDecimal(dto.totalCost, 'totalCost');
    if (totalCost.greaterThanOrEqualTo(100_000_000)) {
      throw new BadRequestException('totalCost es demasiado grande.');
    }
    const { profilesTotal, platformId, supplierId } = dto;
    const email = dto.email.trim();
    if (!email) throw new BadRequestException('Email/usuario requerido.');
    const notes = dto.notes?.trim() || null;
    const dailyCost = this.calcDailyCost(
      totalCost,
      profilesTotal,
      durationDays,
    );

    // Estado inicial: vence hoy → ACTIVE; ya venció → EXPIRED
    const daysLeft = this.daysRemainingByDate(cutoffDate, today);
    const initialStatus = this.isExpired(cutoffDate, today)
      ? 'EXPIRED'
      : 'ACTIVE';

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // 1) Un solo viaje: plataforma, proveedor y cuenta con ese email (si hay)
          const [info] = await tx.$queryRaw<
            {
              platformName: string | null;
              supplierName: string | null;
              accountId: number | null;
              status: string | null;
              openSales: number;
              profilesCount: number;
              maxProfileNo: number;
            }[]
          >`
          SELECT p.name AS "platformName", s.name AS "supplierName",
                 a.id AS "accountId", a.status::text AS status,
                 COALESCE((SELECT COUNT(*) FROM streaming_sales x
                            WHERE x.account_id = a.id
                              AND ((x.status = 'PAUSED' AND COALESCE(x.paused_days_left, 0) > 0)
                                OR (x.status = 'ACTIVE' AND x.cutoff_date::date >= ${today}::date))), 0)::int AS "openSales",
                 COALESCE((SELECT COUNT(*) FROM account_profiles pr WHERE pr.account_id = a.id), 0)::int AS "profilesCount",
                 COALESCE((SELECT MAX(pr.profile_no) FROM account_profiles pr WHERE pr.account_id = a.id), 0)::int AS "maxProfileNo"
            FROM (SELECT 1) one
            LEFT JOIN streaming_platforms p ON p.id = ${platformId} AND p.company_id = ${companyId}
            LEFT JOIN suppliers s ON s.id = ${supplierId} AND s.company_id = ${companyId}
            LEFT JOIN streaming_accounts a ON a.company_id = ${companyId}
                  AND a.platform_id = ${platformId} AND a.email = ${email}`;

          if (!info.platformName)
            throw new NotFoundException('Plataforma no accesible.');
          if (!info.supplierName)
            throw new NotFoundException('Proveedor no accesible.');
          if (info.accountId && info.status !== 'DELETED') {
            throw new BadRequestException(DUPLICATE_ACCOUNT_MSG);
          }

          let accountId: number;
          let result: ReturnType<StreamingAccountsService['assemble']>;

          if (info.accountId) {
            // ── RECICLAR una cuenta eliminada ──
            accountId = info.accountId;
            if (info.openSales > 0) {
              throw new BadRequestException(
                `No se puede reactivar: la cuenta eliminada tiene ${info.openSales} venta(s) a las que todavía se les deben días (activas vigentes o pausadas con días pendientes). Pásalas a otra cuenta, reanúdalas o ciérralas antes.`,
              );
            }

            // Lo que quedó abierto de la vida anterior ya no debe nada (pausas vacías): se cierra.
            await tx.$executeRaw`
              UPDATE streaming_sales SET status = 'CLOSED', updated_at = now()
               WHERE account_id = ${accountId} AND status IN ('ACTIVE','PAUSED')`;

            // Actualiza la cuenta y deja el historial (lo de antes + lo de ahora), todo en una sentencia.
            // `FOR UPDATE` + `status = 'DELETED'` evitan que dos compras simultáneas la reciclen a la vez.
            const recycled = await tx.$queryRaw<{ id: number }[]>`
            WITH old AS (
              SELECT id, supplier_id, purchase_date, cutoff_date, total_cost, profiles_total,
                     duration_days, updated_at
                FROM streaming_accounts
               WHERE id = ${accountId} AND company_id = ${companyId} AND status = 'DELETED'
               FOR UPDATE),
            upd AS (
              UPDATE streaming_accounts a
                 SET supplier_id = ${supplierId}, password = ${dto.password},
                     profiles_total = ${profilesTotal}, duration_days = ${durationDays},
                     purchase_date = ${purchaseDate}, cutoff_date = ${cutoffDate},
                     registered_on = ${today},
                     total_cost = ${totalCost}, notes = ${notes}::text,
                     status = ${initialStatus}::"StreamingAccountStatus", updated_at = now()
                FROM old WHERE a.id = old.id
              RETURNING a.id),
            hist AS (
              INSERT INTO account_reactivation_history
                (company_id, account_id, reactivated_by_user_id, deleted_at,
                 previous_supplier_id, previous_purchase_date, previous_cutoff_date,
                 previous_total_cost, previous_profiles_total, previous_duration_days,
                 new_supplier_id, new_purchase_date, new_cutoff_date,
                 new_total_cost, new_profiles_total, new_duration_days)
              SELECT ${companyId}, old.id, ${userId ?? null}::int, old.updated_at,
                     old.supplier_id, old.purchase_date, old.cutoff_date,
                     old.total_cost, old.profiles_total, old.duration_days,
                     ${supplierId}, ${purchaseDate}, ${cutoffDate},
                     ${totalCost}, ${profilesTotal}, ${durationDays}
                FROM old),
            arch AS (
              UPDATE account_renewals SET archived_at = now()
               WHERE account_id IN (SELECT id FROM old) AND archived_at IS NULL)
            SELECT id FROM upd`;
            if (recycled.length === 0) {
              // otra compra simultánea ya la reactivó
              throw new BadRequestException(DUPLICATE_ACCOUNT_MSG);
            }

            // Perfiles: se ajusta la cantidad y todos quedan libres
            const diff = profilesTotal - info.profilesCount;
            if (diff < 0) {
              // menos perfiles que el ciclo anterior: se quitan los de mayor número
              // (seguro: las ventas viejas guardan su snapshot; profile_id pasa a NULL)
              await tx.$executeRaw`
              DELETE FROM account_profiles
               WHERE id IN (SELECT id FROM account_profiles WHERE account_id = ${accountId}
                             ORDER BY profile_no DESC LIMIT ${-diff})`;
            } else if (diff > 0) {
              // más perfiles: se continúa la numeración para no chocar
              await tx.$executeRaw`
              INSERT INTO account_profiles (account_id, profile_no, status, updated_at)
              SELECT ${accountId}, g, 'AVAILABLE', now()
                FROM generate_series(${info.maxProfileNo + 1}::int, ${info.maxProfileNo + diff}::int) g`;
            }
            await tx.$executeRaw`
            UPDATE account_profiles SET status = 'AVAILABLE', updated_at = now()
             WHERE account_id = ${accountId} AND status <> 'AVAILABLE'`;

            const rows = await tx.$queryRaw<any[]>`
            SELECT ${ACCOUNT_FLAT_COLS}
              FROM streaming_accounts a
              JOIN streaming_platforms pl ON pl.id = a.platform_id
              JOIN suppliers su ON su.id = a.supplier_id
              JOIN account_profiles pr ON pr.account_id = a.id
              LEFT JOIN profile_labels lb ON lb.id = pr.label_id
             WHERE a.id = ${accountId}
             ORDER BY pr.profile_no`;
            result = this.assemble(rows);
          } else {
            // ── CUENTA NUEVA: cuenta + perfiles en una sola sentencia ──
            const rows = await tx.$queryRaw<any[]>`
            WITH a AS (
              INSERT INTO streaming_accounts
                (company_id, platform_id, supplier_id, email, password, profiles_total,
                 duration_days, purchase_date, cutoff_date, registered_on, total_cost, notes, status, updated_at)
              VALUES (${companyId}, ${platformId}, ${supplierId}, ${email}, ${dto.password},
                      ${profilesTotal}, ${durationDays}, ${purchaseDate}, ${cutoffDate}, ${today},
                      ${totalCost}, ${notes}::text, ${initialStatus}::"StreamingAccountStatus", now())
              RETURNING *),
            pr AS (
              INSERT INTO account_profiles (account_id, profile_no, status, updated_at)
              SELECT a.id, g, 'AVAILABLE', now() FROM a, generate_series(1, ${profilesTotal}::int) g
              RETURNING id, account_id, profile_no, status, label_id)
            SELECT ${ACCOUNT_FLAT_COLS}
              FROM a
              JOIN pr ON pr.account_id = a.id
              CROSS JOIN (SELECT ${info.platformName}::text AS name, ${platformId}::int AS id) pl
              CROSS JOIN (SELECT ${info.supplierName}::text AS name, ${supplierId}::int AS id) su
              LEFT JOIN profile_labels lb ON lb.id = pr.label_id
             ORDER BY pr.profile_no`;
            result = this.assemble(rows);
            accountId = result.id;
          }

          // 3) Kardex: la compra entra con los días que le quedan hoy (ver account-entries.util)
          await postEntryDelta(this.kardex, tx, {
            companyId,
            platformId,
            accountId,
            refType: KardexRefType.ACCOUNT_PURCHASE,
            before: [],
            after: [
              {
                key: 'I',
                profiles: profilesTotal,
                start: purchaseDate,
                end: cutoffDate,
                days: durationDays,
                cost: totalCost,
                registeredOn: today,
              },
            ],
          });

          return result;
        },
        // holgura ante picos de latencia de la base (por defecto serían 5 s)
        { timeout: 15_000, maxWait: 10_000 },
      );
    } catch (e: any) {
      // carrera: dos compras simultáneas del mismo email → la segunda choca con el único (23505)
      if ((e?.meta?.code ?? e?.code) === '23505')
        throw new BadRequestException(DUPLICATE_ACCOUNT_MSG);
      throw e;
    }
  }

  /** Arma la cuenta (misma forma que `ACCOUNT_SELECT`) a partir de filas planas: una por perfil. */
  private assemble(rows: any[]) {
    const r = rows[0];
    return {
      id: r.id as number,
      email: r.email as string,
      password: r.password as string,
      profilesTotal: r.profilesTotal as number,
      durationDays: r.durationDays as number,
      purchaseDate: r.purchaseDate as Date,
      cutoffDate: r.cutoffDate as Date,
      totalCost: r.totalCost as string,
      notes: (r.notes ?? null) as string | null,
      status: r.status as StreamingAccountStatus,
      createdAt: r.createdAt as Date,
      updatedAt: r.updatedAt as Date,
      platform: { id: r.platformId as number, name: r.platformName as string },
      supplier: { id: r.supplierId as number, name: r.supplierName as string },
      profiles: rows.map((x) => ({
        id: x.profileId as number,
        profileNo: x.profileNo as number,
        status: x.profileStatus as string,
        labelId: (x.labelId ?? null) as number | null,
        label: x.labelId
          ? {
              id: x.labelId as number,
              name: x.labelName as string,
              color: x.labelColor as string,
            }
          : null,
        sales: [] as any[], // una cuenta recién comprada/reactivada no tiene ventas vigentes
      })),
    };
  }

  /** Historial de reactivaciones de una cuenta (la más reciente primero). */
  async reactivations(id: number, companyId: number) {
    const [exists, rows] = await Promise.all([
      this.prisma.$queryRaw<{ id: number }[]>`
        SELECT id FROM streaming_accounts WHERE id = ${id} AND company_id = ${companyId}`,
      this.prisma.$queryRaw<any[]>`
        SELECT h.id, h.reactivated_at AS "reactivatedAt", h.reactivated_by_user_id AS "reactivatedByUserId",
               h.deleted_at AS "deletedAt",
               json_build_object('supplierId', h.previous_supplier_id, 'supplierName', ps.name,
                 'purchaseDate', to_char(h.previous_purchase_date, 'YYYY-MM-DD'),
                 'cutoffDate', to_char(h.previous_cutoff_date, 'YYYY-MM-DD'),
                 'totalCost', h.previous_total_cost::text, 'profilesTotal', h.previous_profiles_total,
                 'durationDays', h.previous_duration_days) AS previous,
               json_build_object('supplierId', h.new_supplier_id, 'supplierName', ns.name,
                 'purchaseDate', to_char(h.new_purchase_date, 'YYYY-MM-DD'),
                 'cutoffDate', to_char(h.new_cutoff_date, 'YYYY-MM-DD'),
                 'totalCost', h.new_total_cost::text, 'profilesTotal', h.new_profiles_total,
                 'durationDays', h.new_duration_days) AS "current",
               (h.new_purchase_date::date - h.previous_cutoff_date::date) AS "daysInactive"
          FROM account_reactivation_history h
          LEFT JOIN suppliers ps ON ps.id = h.previous_supplier_id
          LEFT JOIN suppliers ns ON ns.id = h.new_supplier_id
         WHERE h.account_id = ${id} AND h.company_id = ${companyId}
         ORDER BY h.reactivated_at DESC, h.id DESC`,
    ]);
    if (!exists[0]) throw new NotFoundException('Cuenta no encontrada.');
    return rows;
  }

  // =========================
  // READ
  // =========================
  // En streaming-accounts.service.ts
  async findAll(companyId: number, limit = 100, platformId?: number) {
    return this.prisma.streamingAccount.findMany({
      where: {
        companyId,
        status: { not: StreamingAccountStatus.DELETED },
        ...(platformId ? { platformId } : {}), // ← solo si viene
      },
      select: ACCOUNT_SELECT,
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  /**
   * Lista paginada para la tabla de cuentas (reemplaza cargar 1000 con todo anidado).
   * Orden FIJO: creación ascendente (`id`). No hay orden por columnas (decisión de producto).
   * Una sola consulta de página + una de conteo, EN PARALELO (≈1 viaje de espera).
   * La página se elige primero (filtros + orden + LIMIT) y SOLO a esas filas se les arman los
   * perfiles (con etiqueta y última venta vigente), así el costo no crece con el total de cuentas.
   * `today` = "hoy" del usuario (X-User-Date): las alertas se cuentan desde ahí.
   */
  async findPage(companyId: number, query: AccountQueryDto, today: Date) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const todayStr = today.toISOString().slice(0, 10);

    // días que faltan para una fecha de corte (negativo = ya venció)
    const daysLeft = (col: string) =>
      Prisma.raw(`(${col}::date - '${todayStr}'::date)`);

    const conds: Prisma.Sql[] = [
      Prisma.sql`a.company_id = ${companyId}`,
      Prisma.sql`a.status <> 'DELETED'`,
    ];
    if (query.platformId)
      conds.push(Prisma.sql`a.platform_id = ${query.platformId}`);

    const q = query.search?.trim();
    if (q) {
      const like = `%${escapeLike(q)}%`;
      conds.push(Prisma.sql`(a.email ILIKE ${like} OR a.password ILIKE ${like}
        OR a.status::text ILIKE ${like} OR pl.name ILIKE ${like} OR su.name ILIKE ${like})`);
    }

    // Filtro de la CUENTA (selección única; ver `AccountFilter`): estado + fecha de corte coherentes
    const d = daysLeft('a.cutoff_date');
    if (query.account === AccountFilter.ACTIVE)
      conds.push(Prisma.sql`a.status = 'ACTIVE' AND ${d} >= 0`);
    else if (query.account === AccountFilter.TODAY)
      conds.push(Prisma.sql`a.status = 'ACTIVE' AND ${d} = 0`);
    else if (query.account === AccountFilter.D1_3)
      conds.push(Prisma.sql`a.status = 'ACTIVE' AND ${d} BETWEEN 1 AND 3`);
    else if (query.account === AccountFilter.EXPIRED)
      conds.push(
        Prisma.sql`a.status <> 'INACTIVE' AND (a.status = 'EXPIRED' OR ${d} < 0)`,
      );
    else if (query.account === AccountFilter.INACTIVE)
      conds.push(Prisma.sql`a.status = 'INACTIVE'`);

    // Etiqueta: al menos un perfil con esa etiqueta
    if (query.labelId)
      conds.push(Prisma.sql`EXISTS (SELECT 1 FROM account_profiles p
        WHERE p.account_id = a.id AND p.label_id = ${query.labelId})`);

    // Alerta de PERFILES: al menos un perfil así (la venta vigente es la última ACTIVE/PAUSED/EXPIRED)
    if (query.profileAlert === ProfileAlertFilter.AVAILABLE) {
      conds.push(Prisma.sql`EXISTS (SELECT 1 FROM account_profiles p
        WHERE p.account_id = a.id AND p.status = 'AVAILABLE')`);
    } else if (query.profileAlert) {
      const sd = daysLeft('ls.cutoff_date');
      // "Pausados": la última venta del perfil está pausada (sin importar el estado del perfil).
      // Los demás: perfil VENDIDO con venta vigente que NO esté pausada (una venta pausada tiene su
      // corte congelado y en la tabla se ve azul; no cuenta como vencida ni por vencer).
      const cond =
        query.profileAlert === ProfileAlertFilter.PAUSED
          ? Prisma.sql`ls.status = 'PAUSED'`
          : Prisma.sql`p.status = 'SOLD' AND ls.status <> 'PAUSED' AND ${
              query.profileAlert === ProfileAlertFilter.EXPIRED
                ? Prisma.sql`${sd} < 0`
                : query.profileAlert === ProfileAlertFilter.TODAY
                  ? Prisma.sql`${sd} = 0`
                  : Prisma.sql`${sd} BETWEEN 1 AND 3` // D1_3
            }`;
      conds.push(Prisma.sql`EXISTS (
        SELECT 1 FROM account_profiles p
          JOIN LATERAL (SELECT s.status, s.cutoff_date FROM streaming_sales s
                         WHERE s.profile_id = p.id AND s.status IN ('ACTIVE','PAUSED','EXPIRED')
                         ORDER BY s.created_at DESC LIMIT 1) ls ON true
         WHERE p.account_id = a.id AND ${cond})`);
    }

    const where = Prisma.join(conds, ' AND ');
    // Orden FIJO por creación ascendente (decisión de producto: la cuenta nueva va al final y
    // nada se reordena al editar o vender). Sin orden configurable a propósito.
    const orderBy = Prisma.sql`a.id ASC`;

    const base = Prisma.sql`FROM streaming_accounts a
        JOIN streaming_platforms pl ON pl.id = a.platform_id
        JOIN suppliers su ON su.id = a.supplier_id
       WHERE ${where}`;

    const [rows, count] = await Promise.all([
      this.prisma.$queryRaw<any[]>`
        WITH page AS (
          SELECT a.id, row_number() OVER (ORDER BY ${orderBy}) AS pos
            ${base}
           ORDER BY ${orderBy}
           LIMIT ${limit} OFFSET ${(page - 1) * limit})
        SELECT a.id, a.email, a.password, a.profiles_total AS "profilesTotal",
               a.duration_days AS "durationDays", a.purchase_date AS "purchaseDate",
               a.cutoff_date AS "cutoffDate", a.total_cost::text AS "totalCost", a.notes,
               a.status::text AS status, a.created_at AS "createdAt", a.updated_at AS "updatedAt",
               a.platform_id AS "platformId", pl.name AS "platformName",
               a.supplier_id AS "supplierId", su.name AS "supplierName",
               COALESCE(pr.profiles, '[]'::json) AS profiles
          FROM page
          JOIN streaming_accounts a ON a.id = page.id
          JOIN streaming_platforms pl ON pl.id = a.platform_id
          JOIN suppliers su ON su.id = a.supplier_id
          LEFT JOIN LATERAL (
            SELECT json_agg(json_build_object(
                     'id', p.id, 'profileNo', p.profile_no, 'status', p.status::text,
                     'labelId', p.label_id,
                     'label', CASE WHEN lb.id IS NULL THEN NULL
                                   ELSE json_build_object('id', lb.id, 'name', lb.name, 'color', lb.color) END,
                     'sales', CASE WHEN ls.id IS NULL THEN '[]'::json
                                   ELSE json_build_array(json_build_object(
                                          'id', ls.id, 'status', ls.status::text,
                                          'cutoffDate', to_char(ls.cutoff_date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) END
                   ) ORDER BY p.profile_no) AS profiles
              FROM account_profiles p
              LEFT JOIN profile_labels lb ON lb.id = p.label_id
              LEFT JOIN LATERAL (
                SELECT s.id, s.status, s.cutoff_date FROM streaming_sales s
                 WHERE s.profile_id = p.id AND s.status IN ('ACTIVE','PAUSED','EXPIRED')
                 ORDER BY s.created_at DESC LIMIT 1) ls ON true
             WHERE p.account_id = a.id) pr ON true
         ORDER BY page.pos`,
      this.prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n ${base}`,
    ]);
    const total = count[0]?.n ?? 0;

    return {
      data: rows.map((r) => ({
        id: r.id as number,
        email: r.email as string,
        password: r.password as string,
        profilesTotal: r.profilesTotal as number,
        durationDays: r.durationDays as number,
        purchaseDate: r.purchaseDate as Date,
        cutoffDate: r.cutoffDate as Date,
        totalCost: r.totalCost as string,
        notes: (r.notes ?? null) as string | null,
        status: r.status as StreamingAccountStatus,
        createdAt: r.createdAt as Date,
        updatedAt: r.updatedAt as Date,
        platformId: r.platformId as number,
        platform: {
          id: r.platformId as number,
          name: r.platformName as string,
        },
        supplier: {
          id: r.supplierId as number,
          name: r.supplierName as string,
        },
        profiles: r.profiles as any[],
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasNext: page * limit < total,
        hasPrev: page > 1,
      },
    };
  }

  /**
   * Cuentas ACTIVAS de una plataforma con sus perfiles (solo id/número/estado): lo mínimo que necesitan
   * los modales "Reemplazar cuenta" y "Transferir venta" para elegir destino. Una sola consulta.
   */
  async targets(companyId: number, platformId: number) {
    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT a.id, a.email, a.status::text AS status, a.platform_id AS "platformId",
             a.cutoff_date AS "cutoffDate", pl.name AS "platformName",
             COALESCE(json_agg(json_build_object('id', p.id, 'profileNo', p.profile_no, 'status', p.status::text)
                               ORDER BY p.profile_no) FILTER (WHERE p.id IS NOT NULL), '[]'::json) AS profiles
        FROM streaming_accounts a
        JOIN streaming_platforms pl ON pl.id = a.platform_id
        LEFT JOIN account_profiles p ON p.account_id = a.id
       WHERE a.company_id = ${companyId} AND a.platform_id = ${platformId} AND a.status = 'ACTIVE'
       GROUP BY a.id, pl.name
       ORDER BY a.email`;
    return rows.map((r) => ({
      id: r.id as number,
      email: r.email as string,
      status: r.status as StreamingAccountStatus,
      platformId: r.platformId as number,
      cutoffDate: r.cutoffDate as Date,
      platform: { id: r.platformId as number, name: r.platformName as string },
      profiles: r.profiles as any[],
    }));
  }

  async findOne(id: number, companyId: number) {
    const account = await this.prisma.streamingAccount.findFirst({
      where: {
        id,
        companyId,
        status: { not: StreamingAccountStatus.DELETED },
      },
      select: ACCOUNT_SELECT,
    });
    if (!account) throw new NotFoundException('Cuenta no encontrada.');
    return account;
  }

  async findAllProfiles(companyId: number) {
    const profiles = await this.prisma.accountProfile.findMany({
      where: {
        account: {
          companyId,
          status: { not: StreamingAccountStatus.DELETED },
        },
      },
      select: {
        id: true,
        profileNo: true,
        status: true,
        labelId: true,
        label: { select: { id: true, name: true, color: true } },
        account: {
          select: {
            id: true,
            email: true,
            password: true,
            cutoffDate: true,
            status: true,
            platform: { select: { id: true, name: true } },
            supplier: { select: { id: true, name: true } },
          },
        },
        sales: {
          where: {
            status: {
              in: [SaleStatus.ACTIVE, SaleStatus.PAUSED, SaleStatus.EXPIRED],
            },
          },

          select: {
            id: true,
            salePrice: true,
            saleDate: true,
            daysAssigned: true,
            cutoffDate: true,
            costAtSale: true,
            dailyCost: true,
            notes: true,
            status: true,
            renewalStatus: true,
            pausedAt: true,
            pausedDaysLeft: true,
            creditAmount: true,
            creditRefunded: true,
            customer: { select: { id: true, name: true, contact: true } },
          },
          orderBy: { createdAt: 'desc' as const },
          take: 1,
        },
      },
      orderBy: [
        { account: { platform: { name: 'asc' } } },
        { account: { email: 'asc' } },
        { profileNo: 'asc' },
      ],
    });

    return profiles;
  }
}
