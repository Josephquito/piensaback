import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { KardexRefType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { KardexService } from '../kardex/kardex.service';
import { EntryLot, postEntryDelta } from './account-entries.util';
import { StreamingAccountsService } from './streaming-accounts.service';
import { RenewAccountDto } from './dto/renew-account.dto';
import { CorrectRenewalDto } from './dto/correct-renewal.dto';
import { parseDayUTC, resolvePeriod } from './account-period.util';
import {
  pauseAccountSalesAndBlockProfiles,
  resumeAccountSalesAndUnblockProfiles,
} from './account-state.util';

const dayStr = (d: Date) => d.toISOString().slice(0, 10);

/**
 * RENOVAR una cuenta = una compra más de la MISMA cuenta (mismo correo, clave y proveedor).
 *
 * - NO crea otra cuenta ni pisa la compra inicial (`purchaseDate`, `durationDays`, `totalCost` de la cuenta
 *   se quedan): guarda una fila en `account_renewals` (trazabilidad) y solo extiende `cutoffDate`.
 * - Corte nuevo = inicio + período. Inicio = el corte actual si la cuenta sigue vigente (los días se SUMAN),
 *   o la fecha de compra si ya estaba vencida (cuenta desde hoy, sin regalar los días que pasaron).
 *   Período: meses de calendario (31-ene + 1 mes = 28-feb) o días exactos, igual que la compra.
 * - Si estaba vencida y el corte nuevo ya no lo está: vuelve a ACTIVE, sus perfiles BLOCKED a AVAILABLE y sus
 *   ventas PAUSED se reanudan con su corte intacto (igual que el proceso diario, al revés).
 * - Las compras del proveedor suman la renovación (el proveedor de la cuenta).
 * - Kardex: se conserva lo que ya hacía (entrada de perfiles × días del período); no se tocó el modelo contable.
 */
@Injectable()
export class StreamingAccountRenewalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly kardex: KardexService,
    private readonly accounts: StreamingAccountsService,
  ) {}

  async renew(
    id: number,
    dto: RenewAccountDto,
    companyId: number,
    today: Date,
    userId?: number,
  ) {
    const totalCost = this.accounts.parseDecimal(dto.totalCost, 'totalCost');
    if (totalCost.greaterThanOrEqualTo(100_000_000))
      throw new BadRequestException('totalCost es demasiado grande.');
    const purchaseDate =
      dto.purchaseDate !== undefined
        ? parseDayUTC(dto.purchaseDate, 'purchaseDate')
        : today;

    await this.prisma.$transaction(
      async (tx) => {
        // 1) La cuenta, bloqueada (dos renovaciones a la vez no se pisan)
        const [cur] = await tx.$queryRaw<any[]>`
          SELECT a.status::text AS status, a.cutoff_date AS "cutoffDate", a.platform_id AS "platformId",
                 a.profiles_total AS "profilesTotal", a.supplier_id AS "supplierId"
            FROM streaming_accounts a
           WHERE a.id = ${id} AND a.company_id = ${companyId}
           FOR UPDATE OF a`;
        if (!cur) throw new NotFoundException('Cuenta no encontrada.');
        if (cur.status === 'DELETED')
          throw new BadRequestException('La cuenta está eliminada.');

        // 2) Período: se suma al corte vigente, o arranca en la fecha de compra si ya venció
        const oldCutoff: Date = cur.cutoffDate;
        const start = purchaseDate > oldCutoff ? purchaseDate : oldCutoff;
        const { cutoffDate: newCutoff, durationDays } = resolvePeriod(
          start,
          dto,
        );

        const stillExpired = this.accounts.isExpired(newCutoff, today);
        const newStatus =
          cur.status === 'EXPIRED' && !stillExpired ? 'ACTIVE' : cur.status;

        // 3) La renovación (trazabilidad) y el corte nuevo, en una sola sentencia
        const [ins] = await tx.$queryRaw<{ id: number }[]>`
          WITH r AS (
            INSERT INTO account_renewals (company_id, account_id, supplier_id, purchase_date, period_start,
                                          period_end, duration_days, total_cost, previous_cutoff_date,
                                          previous_status, created_by_user_id, registered_on)
            VALUES (${companyId}, ${id}, ${cur.supplierId}, ${purchaseDate}, ${start}, ${newCutoff},
                    ${durationDays}, ${totalCost}, ${oldCutoff}, ${cur.status}::"StreamingAccountStatus",
                    ${userId ?? null}, ${today})
            RETURNING id),
          u AS (
            UPDATE streaming_accounts
               SET cutoff_date = ${newCutoff}, status = ${newStatus}::"StreamingAccountStatus", updated_at = now()
             WHERE id = ${id})
          SELECT id FROM r`;

        // 4) Vuelve a estar vigente: perfiles y ventas se reanudan
        if (cur.status === 'EXPIRED' && newStatus === 'ACTIVE')
          await resumeAccountSalesAndUnblockProfiles(tx, id, dayStr(today));

        // 5) Kardex: la renovación entra con los días que le quedan hoy (una cuenta INACTIVA ya no está en el
        //    inventario: al reactivarla entra con lo que le quede)
        if (cur.status !== 'INACTIVE')
          await postEntryDelta(this.kardex, tx, {
            companyId,
            platformId: cur.platformId,
            accountId: id,
            refType: KardexRefType.ACCOUNT_RENEWAL,
            before: [],
            after: [
              {
                key: `R${ins.id}`,
                profiles: cur.profilesTotal,
                start,
                end: newCutoff,
                days: durationDays,
                cost: totalCost,
                registeredOn: today,
              },
            ],
          });
      },
      { timeout: 15_000, maxWait: 10_000 },
    );

    return this.accounts.findOne(id, companyId);
  }

  /**
   * Corrige la ÚLTIMA renovación (días, costo o fecha de compra). El corte de la cuenta se recalcula desde el
   * corte que tenía antes de esa renovación, y el estado/perfiles/ventas siguen al corte nuevo.
   * Kardex: solo se ajusta la diferencia de perfil-días (igual que al editar fechas); el costo no se reabre.
   */
  async correct(
    id: number,
    renewalId: number,
    dto: CorrectRenewalDto,
    companyId: number,
    today: Date,
  ) {
    if (dto.periodMonths !== undefined && dto.durationDays !== undefined)
      throw new BadRequestException(
        'Indica el período en meses (periodMonths) o en días exactos (durationDays), solo uno de los dos.',
      );
    if (
      dto.purchaseDate === undefined &&
      dto.periodMonths === undefined &&
      dto.durationDays === undefined &&
      dto.totalCost === undefined
    )
      throw new BadRequestException('No hay nada que corregir.');
    const newCost =
      dto.totalCost !== undefined
        ? this.accounts.parseDecimal(dto.totalCost, 'totalCost')
        : undefined;
    if (newCost && newCost.greaterThanOrEqualTo(100_000_000))
      throw new BadRequestException('totalCost es demasiado grande.');
    const newPurchase =
      dto.purchaseDate !== undefined
        ? parseDayUTC(dto.purchaseDate, 'purchaseDate')
        : undefined;

    await this.prisma.$transaction(
      async (tx) => {
        const { cur, r } = await this.lockLast(tx, id, renewalId, companyId);

        const purchaseDate: Date = newPurchase ?? r.purchaseDate;
        const prevCutoff: Date = r.previousCutoff;
        const start = purchaseDate > prevCutoff ? purchaseDate : prevCutoff;
        const { cutoffDate: newCutoff, durationDays } = resolvePeriod(
          start,
          dto.periodMonths !== undefined
            ? { periodMonths: dto.periodMonths }
            : { durationDays: dto.durationDays ?? r.durationDays },
        );
        const cost = newCost ?? new Prisma.Decimal(r.totalCost);

        if (
          newCutoff.getTime() === r.periodEnd.getTime() &&
          purchaseDate.getTime() === r.purchaseDate.getTime() &&
          cost.equals(new Prisma.Decimal(r.totalCost))
        )
          return; // nada cambió

        const expired = this.accounts.isExpired(newCutoff, today);
        const newStatus =
          cur.status === 'ACTIVE' && expired
            ? 'EXPIRED'
            : cur.status === 'EXPIRED' && !expired
              ? 'ACTIVE'
              : cur.status;

        await tx.$executeRaw`
          WITH r AS (
            UPDATE account_renewals
               SET purchase_date = ${purchaseDate}, period_start = ${start}, period_end = ${newCutoff},
                   duration_days = ${durationDays}, total_cost = ${cost}
             WHERE id = ${renewalId})
          UPDATE streaming_accounts
             SET cutoff_date = ${newCutoff}, status = ${newStatus}::"StreamingAccountStatus", updated_at = now()
           WHERE id = ${id}`;

        const todayStr = dayStr(today);
        if (cur.status === 'ACTIVE' && newStatus === 'EXPIRED')
          await pauseAccountSalesAndBlockProfiles(tx, id, todayStr);
        else if (cur.status === 'EXPIRED' && newStatus === 'ACTIVE')
          await resumeAccountSalesAndUnblockProfiles(tx, id, todayStr);

        // Kardex: la renovación entra con sus días nuevos (solo la diferencia)
        if (cur.status !== 'INACTIVE')
          await postEntryDelta(this.kardex, tx, {
            companyId,
            platformId: cur.platformId,
            accountId: id,
            refType: KardexRefType.ACCOUNT_RENEWAL,
            before: [this.lotOf(cur, r)],
            after: [
              {
                ...this.lotOf(cur, r),
                start,
                end: newCutoff,
                days: durationDays,
                cost,
              },
            ],
          });
      },
      { timeout: 15_000, maxWait: 10_000 },
    );

    return this.accounts.findOne(id, companyId);
  }

  /**
   * Deshace la ÚLTIMA renovación (se renovó por error): la borra, la cuenta vuelve al corte que tenía antes y
   * el estado/perfiles/ventas siguen a ese corte. La renovación deja de sumar al proveedor.
   */
  async undo(id: number, renewalId: number, companyId: number, today: Date) {
    await this.prisma.$transaction(
      async (tx) => {
        const { cur, r } = await this.lockLast(tx, id, renewalId, companyId);

        const prevCutoff: Date = r.previousCutoff;
        const expired = this.accounts.isExpired(prevCutoff, today);
        const newStatus =
          cur.status === 'ACTIVE' && expired
            ? 'EXPIRED'
            : cur.status === 'EXPIRED' && !expired
              ? 'ACTIVE'
              : cur.status;

        await tx.$executeRaw`
          WITH d AS (DELETE FROM account_renewals WHERE id = ${renewalId})
          UPDATE streaming_accounts
             SET cutoff_date = ${prevCutoff}, status = ${newStatus}::"StreamingAccountStatus", updated_at = now()
           WHERE id = ${id}`;

        const todayStr = dayStr(today);
        if (cur.status === 'ACTIVE' && newStatus === 'EXPIRED')
          await pauseAccountSalesAndBlockProfiles(tx, id, todayStr);
        else if (cur.status === 'EXPIRED' && newStatus === 'ACTIVE')
          await resumeAccountSalesAndUnblockProfiles(tx, id, todayStr);

        if (cur.status !== 'INACTIVE')
          await postEntryDelta(this.kardex, tx, {
            companyId,
            platformId: cur.platformId,
            accountId: id,
            refType: KardexRefType.ACCOUNT_RENEWAL,
            before: [this.lotOf(cur, r)],
            after: [],
          });
      },
      { timeout: 15_000, maxWait: 10_000 },
    );

    return this.accounts.findOne(id, companyId);
  }

  /** La renovación como lote de entrada al kardex */
  private lotOf(cur: any, r: any): EntryLot {
    return {
      key: `R${r.id}`,
      profiles: cur.profilesTotal,
      start: r.periodStart,
      end: r.periodEnd,
      days: r.durationDays,
      cost: new Prisma.Decimal(r.totalCost),
      registeredOn: r.registeredOn,
    };
  }

  /** Bloquea la cuenta y trae la renovación; solo la última (la más reciente sin archivar) se puede tocar. */
  private async lockLast(
    tx: Prisma.TransactionClient,
    id: number,
    renewalId: number,
    companyId: number,
  ) {
    const [cur] = await tx.$queryRaw<any[]>`
      SELECT a.status::text AS status, a.platform_id AS "platformId", a.profiles_total AS "profilesTotal"
        FROM streaming_accounts a
       WHERE a.id = ${id} AND a.company_id = ${companyId}
       FOR UPDATE OF a`;
    if (!cur) throw new NotFoundException('Cuenta no encontrada.');
    if (cur.status === 'DELETED')
      throw new BadRequestException('La cuenta está eliminada.');
    const [r] = await tx.$queryRaw<any[]>`
      SELECT r.id, r.purchase_date AS "purchaseDate", r.period_start AS "periodStart", r.period_end AS "periodEnd",
             r.registered_on AS "registeredOn",
             r.duration_days AS "durationDays", r.total_cost::text AS "totalCost",
             r.previous_cutoff_date AS "previousCutoff",
             r.id = (SELECT max(x.id) FROM account_renewals x WHERE x.account_id = r.account_id AND x.archived_at IS NULL) AS "isLast"
        FROM account_renewals r
       WHERE r.id = ${renewalId} AND r.account_id = ${id} AND r.company_id = ${companyId} AND r.archived_at IS NULL`;
    if (!r) throw new NotFoundException('Renovación no encontrada.');
    if (!r.isLast)
      throw new BadRequestException(
        'Solo se puede corregir o deshacer la última renovación. Deshaz primero las posteriores.',
      );
    return { cur, r };
  }

  /**
   * Trazabilidad de la cuenta: la compra inicial y cada renovación, de la más reciente a la más antigua.
   * (Las renovaciones de un ciclo anterior —cuenta eliminada y vuelta a comprar— no se muestran.)
   */
  async purchases(id: number, companyId: number, today?: Date) {
    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT * FROM (
        SELECT 'INITIAL' AS kind, 0 AS n, NULL::int AS id, NULL::timestamp AS "previousCutoff", false AS editable,
               a.purchase_date AS "purchaseDate", a.purchase_date AS "periodStart",
               a.purchase_date + a.duration_days * INTERVAL '1 day' AS "periodEnd",
               a.duration_days AS "durationDays", a.total_cost::text AS "totalCost",
               su.id AS "supplierId", su.name AS "supplierName"
          FROM streaming_accounts a LEFT JOIN suppliers su ON su.id = a.supplier_id
         WHERE a.id = ${id} AND a.company_id = ${companyId}
        UNION ALL
        SELECT 'RENEWAL', ROW_NUMBER() OVER (ORDER BY r.period_start, r.id)::int, r.id, r.previous_cutoff_date,
               r.id = MAX(r.id) OVER (),
               r.purchase_date, r.period_start,
               r.period_end, r.duration_days, r.total_cost::text, su.id, su.name
          FROM account_renewals r LEFT JOIN suppliers su ON su.id = r.supplier_id
         WHERE r.account_id = ${id} AND r.company_id = ${companyId} AND r.archived_at IS NULL
      ) x ORDER BY x."periodStart" DESC, x.n DESC`;
    if (!rows.length) throw new NotFoundException('Cuenta no encontrada.');
    // La compra vigente (la que "Editar" modifica): la última que ya empezó; si ninguna, la inicial
    const t = (today ?? new Date()).toISOString().slice(0, 10);
    let cur = rows.findIndex(
      (r) => r.periodStart.toISOString().slice(0, 10) <= t,
    );
    if (cur < 0) cur = rows.length - 1;
    return rows.map((r, i) => ({
      /** La que se modifica al editar la cuenta */
      current: i === cur,
      kind: r.kind as 'INITIAL' | 'RENEWAL',
      id: r.id as number | null,
      previousCutoff: r.previousCutoff as Date | null,
      /** Solo la última renovación se puede corregir o deshacer */
      editable: r.editable as boolean,
      purchaseDate: r.purchaseDate,
      periodStart: r.periodStart,
      periodEnd: r.periodEnd,
      durationDays: r.durationDays,
      totalCost: r.totalCost,
      supplier: r.supplierId
        ? { id: r.supplierId, name: r.supplierName }
        : null,
    }));
  }
}
