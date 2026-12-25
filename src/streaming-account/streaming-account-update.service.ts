import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { KardexRefType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { KardexService } from '../kardex/kardex.service';
import { EntryLot, postEntryDelta } from './account-entries.util';
import {
  DUPLICATE_ACCOUNT_MSG,
  StreamingAccountsService,
} from './streaming-accounts.service';
import { UpdateStreamingAccountDto } from './dto/update-streaming-account.dto';
import { addDaysUTC, parseDayUTC, resolvePeriod } from './account-period.util';
import {
  freeDeletedEmail,
  pauseAccountSalesAndBlockProfiles,
  resumeAccountSalesAndUnblockProfiles,
} from './account-state.util';

const pgCode = (e: any) => e?.meta?.code ?? e?.code;
const dayStr = (d: Date) => d.toISOString().slice(0, 10);

/**
 * EDITAR los datos de una cuenta (sin costo).
 *
 * Dos caminos, para que lo común sea rápido:
 *  - RÁPIDO (solo email / clave / notas / proveedor): UNA sentencia, sin transacción. Si el email choca con
 *    el de una cuenta ELIMINADA se libera ese nombre y se reintenta (caso raro).
 *  - CON TRANSACCIÓN (fecha de compra, período o plataforma): bloquea la cuenta, recalcula el corte
 *    (compra + meses de calendario o días exactos; sin período nuevo conserva los días), recalcula el
 *    estado y ajusta el kardex por la diferencia de días.
 *
 * Estado según el corte (lo mismo que hace el proceso diario, pero al instante):
 *  - ACTIVA que queda vencida → EXPIRED: ventas ACTIVE → PAUSED (con sus días y crédito) y perfiles libres → BLOCKED.
 *  - VENCIDA que deja de estarlo → ACTIVE: perfiles BLOCKED → AVAILABLE y ventas PAUSED → ACTIVE con su corte intacto (igual que renovar).
 *  - INACTIVE no cambia de estado por fechas.
 * Kardex: se deja con la lógica que ya existía (no se toca el modelo contable).
 */
@Injectable()
export class StreamingAccountUpdateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly kardex: KardexService,
    private readonly accounts: StreamingAccountsService,
  ) {}

  async update(
    id: number,
    dto: UpdateStreamingAccountDto,
    companyId: number,
    today: Date,
  ) {
    if (dto.periodMonths !== undefined && dto.durationDays !== undefined)
      throw new BadRequestException(
        'Indica el período en meses (periodMonths) o en días exactos (durationDays), solo uno de los dos.',
      );
    const email = dto.email !== undefined ? dto.email.trim() : undefined;
    if (email === '') throw new BadRequestException('Email/usuario requerido.');

    const needsTx =
      dto.platformId !== undefined ||
      dto.purchaseDate !== undefined ||
      dto.periodMonths !== undefined ||
      dto.durationDays !== undefined;

    if (needsTx) await this.updateWithDates(id, dto, email, companyId, today);
    else await this.updateFast(id, dto, email, companyId);

    return this.accounts.findOne(id, companyId);
  }

  // ─────────────────────────── camino rápido ───────────────────────────
  private async updateFast(
    id: number,
    dto: UpdateStreamingAccountDto,
    email: string | undefined,
    companyId: number,
  ) {
    const notesSent = dto.notes !== undefined;
    const notes = dto.notes?.trim() ? dto.notes.trim() : null;

    const run = () => this.prisma.$queryRaw<{ id: number }[]>`
      UPDATE streaming_accounts a SET
        email       = COALESCE(${email ?? null}::text, a.email),
        password    = COALESCE(${dto.password ?? null}::text, a.password),
        supplier_id = COALESCE(${dto.supplierId ?? null}::int, a.supplier_id),
        notes       = CASE WHEN ${notesSent}::boolean THEN ${notes}::text ELSE a.notes END,
        updated_at  = now()
      WHERE a.id = ${id} AND a.company_id = ${companyId} AND a.status <> 'DELETED'
        AND (${dto.supplierId ?? null}::int IS NULL OR EXISTS (
              SELECT 1 FROM suppliers s WHERE s.id = ${dto.supplierId ?? null}::int AND s.company_id = ${companyId}))
      RETURNING a.id`;

    let rows: { id: number }[];
    try {
      rows = await run();
    } catch (e: any) {
      if (pgCode(e) !== '23505' || email === undefined) throw e;
      // ¿choca con una cuenta ELIMINADA? se le libera el nombre y se reintenta una vez
      const freed = await freeDeletedEmail(this.prisma, id, email, companyId);
      if (!freed) throw new BadRequestException(DUPLICATE_ACCOUNT_MSG);
      try {
        rows = await run();
      } catch (e2: any) {
        if (pgCode(e2) === '23505')
          throw new BadRequestException(DUPLICATE_ACCOUNT_MSG);
        throw e2;
      }
    }
    if (rows.length === 0) await this.explainMissing(id, dto, companyId);
  }

  /** El UPDATE no tocó nada: decir por qué (cuenta inexistente, eliminada o proveedor ajeno). */
  private async explainMissing(
    id: number,
    dto: UpdateStreamingAccountDto,
    companyId: number,
  ): Promise<never> {
    const a = await this.prisma.streamingAccount.findFirst({
      where: { id, companyId },
      select: { status: true },
    });
    if (!a) throw new NotFoundException('Cuenta no encontrada.');
    if (a.status === 'DELETED')
      throw new BadRequestException('La cuenta está eliminada.');
    if (dto.supplierId !== undefined)
      throw new NotFoundException('Proveedor no accesible.');
    throw new NotFoundException('Cuenta no encontrada.');
  }

  // ─────────────────────── camino con transacción ───────────────────────
  private async updateWithDates(
    id: number,
    dto: UpdateStreamingAccountDto,
    email: string | undefined,
    companyId: number,
    today: Date,
  ) {
    const notesSent = dto.notes !== undefined;
    const notes = dto.notes?.trim() ? dto.notes.trim() : null;
    const hasPeriod =
      dto.purchaseDate !== undefined ||
      dto.periodMonths !== undefined ||
      dto.durationDays !== undefined;
    const newPurchaseInput =
      dto.purchaseDate !== undefined
        ? parseDayUTC(dto.purchaseDate, 'purchaseDate')
        : undefined;

    await this.prisma.$transaction(
      async (tx) => {
        // 1) La cuenta bloqueada + todo lo que hay que validar, en un solo viaje
        const [cur] = await tx.$queryRaw<any[]>`
          SELECT a.platform_id AS "platformId", a.status::text AS status, a.profiles_total AS "profilesTotal",
                 a.duration_days AS "durationDays", a.total_cost::text AS "totalCost",
                 a.purchase_date AS "purchaseDate", a.cutoff_date AS "cutoffDate", a.registered_on AS "registeredOn",
                 (SELECT count(*)::int FROM streaming_sales s WHERE s.account_id = a.id AND s.status IN ('ACTIVE','PAUSED')) AS "openSales",
                 (SELECT count(*)::int FROM account_profiles p WHERE p.account_id = a.id AND p.status = 'AVAILABLE') AS "available",
                 (SELECT count(*)::int FROM account_renewals r WHERE r.account_id = a.id AND r.archived_at IS NULL) AS "renewals",
                 (${dto.platformId ?? null}::int IS NULL OR EXISTS (SELECT 1 FROM streaming_platforms x WHERE x.id = ${dto.platformId ?? null}::int AND x.company_id = ${companyId})) AS "platformOk",
                 (${dto.supplierId ?? null}::int IS NULL OR EXISTS (SELECT 1 FROM suppliers x WHERE x.id = ${dto.supplierId ?? null}::int AND x.company_id = ${companyId})) AS "supplierOk"
            FROM streaming_accounts a
           WHERE a.id = ${id} AND a.company_id = ${companyId}
           FOR UPDATE OF a`;
        if (!cur) throw new NotFoundException('Cuenta no encontrada.');
        if (cur.status === 'DELETED')
          throw new BadRequestException('La cuenta está eliminada.');
        if (!cur.platformOk)
          throw new NotFoundException('Plataforma no accesible.');
        if (!cur.supplierOk)
          throw new NotFoundException('Proveedor no accesible.');

        const platformChanged =
          dto.platformId !== undefined && dto.platformId !== cur.platformId;
        if (platformChanged && cur.openSales > 0)
          throw new BadRequestException(
            `No se puede cambiar de plataforma: hay ${cur.openSales} ventas vigentes (activas o pausadas). Ciérralas primero.`,
          );

        // 2) Período nuevo (compra + meses o días); sin período nuevo se conserva el corte actual
        const oldCutoff: Date = cur.cutoffDate;
        let newPurchase: Date = cur.purchaseDate;
        let newCutoff: Date = oldCutoff;
        let newDays: number = cur.durationDays;
        // Lotes de entrada al kardex, antes y después (ver account-entries.util)
        const lotInitial = (
          start: Date,
          end: Date,
          days: number,
        ): EntryLot => ({
          key: 'I',
          profiles: cur.profilesTotal,
          start,
          end,
          days,
          cost: new Prisma.Decimal(cur.totalCost),
          registeredOn: cur.registeredOn,
        });
        let lotsBefore: EntryLot[] = [
          lotInitial(
            cur.purchaseDate,
            addDaysUTC(cur.purchaseDate, cur.durationDays),
            cur.durationDays,
          ),
        ];
        let lotsAfter: EntryLot[] = lotsBefore;
        if (hasPeriod && cur.renewals > 0) {
          const r = await this.reschedule(
            tx,
            id,
            cur,
            dto,
            newPurchaseInput,
            today,
          );
          newPurchase = r.initialPurchase;
          newDays = r.initialDays;
          newCutoff = r.cutoff;
          lotsBefore = r.lotsBefore;
          lotsAfter = r.lotsAfter;
        } else if (hasPeriod) {
          newPurchase = newPurchaseInput ?? cur.purchaseDate;
          const r = resolvePeriod(
            newPurchase,
            dto.periodMonths !== undefined
              ? { periodMonths: dto.periodMonths }
              : { durationDays: dto.durationDays ?? cur.durationDays },
          );
          newCutoff = r.cutoffDate;
          newDays = r.durationDays;
          lotsAfter = [lotInitial(newPurchase, newCutoff, newDays)];
        }

        // 3) Estado nuevo según el corte (INACTIVE no cambia por fechas)
        const expired = this.accounts.isExpired(newCutoff, today);
        const newStatus =
          cur.status === 'ACTIVE' && expired
            ? 'EXPIRED'
            : cur.status === 'EXPIRED' && !expired
              ? 'ACTIVE'
              : cur.status;

        // 4) Si el email (o la plataforma) pasa a ocupar el nombre de una cuenta ELIMINADA, se le libera
        const finalPlatform = dto.platformId ?? cur.platformId;
        if (email !== undefined || platformChanged) {
          const finalEmail =
            email ??
            (
              await tx.$queryRaw<
                { email: string }[]
              >`SELECT email FROM streaming_accounts WHERE id = ${id}`
            )[0].email;
          await freeDeletedEmail(tx, id, finalEmail, companyId, finalPlatform);
        }

        // 5) La cuenta
        try {
          await tx.$executeRaw`
            UPDATE streaming_accounts SET
              email         = COALESCE(${email ?? null}::text, email),
              password      = COALESCE(${dto.password ?? null}::text, password),
              supplier_id   = COALESCE(${dto.supplierId ?? null}::int, supplier_id),
              platform_id   = ${finalPlatform},
              notes         = CASE WHEN ${notesSent}::boolean THEN ${notes}::text ELSE notes END,
              purchase_date = ${newPurchase},
              cutoff_date   = ${newCutoff},
              duration_days = ${newDays},
              status        = ${newStatus}::"StreamingAccountStatus",
              updated_at    = now()
            WHERE id = ${id}`;
        } catch (e: any) {
          if (pgCode(e) === '23505')
            throw new BadRequestException(DUPLICATE_ACCOUNT_MSG);
          throw e;
        }

        // 6) Perfiles y ventas siguen al estado de la cuenta (lo mismo que el proceso diario / renovar)
        const todayStr = dayStr(today);
        if (newStatus === 'EXPIRED' && cur.status !== 'EXPIRED')
          await pauseAccountSalesAndBlockProfiles(tx, id, todayStr);
        else if (newStatus === 'ACTIVE' && cur.status === 'EXPIRED')
          await resumeAccountSalesAndUnblockProfiles(tx, id, todayStr);

        // 7) Kardex: las entradas salen de los lotes; solo se publica la diferencia. Una cuenta INACTIVA ya no
        //    está en el inventario (al reactivarla entra con lo que le quede).
        if (hasPeriod || platformChanged) {
          if (cur.status !== 'INACTIVE') {
            const ref = KardexRefType.ACCOUNT_UPDATE;
            if (platformChanged) {
              // sale de la plataforma anterior y entra en la nueva
              await postEntryDelta(this.kardex, tx, {
                companyId,
                platformId: cur.platformId,
                accountId: id,
                refType: ref,
                before: lotsBefore,
                after: [],
              });
              await postEntryDelta(this.kardex, tx, {
                companyId,
                platformId: dto.platformId!,
                accountId: id,
                refType: ref,
                before: [],
                after: lotsAfter,
              });
            } else {
              await postEntryDelta(this.kardex, tx, {
                companyId,
                platformId: cur.platformId,
                accountId: id,
                refType: ref,
                before: lotsBefore,
                after: lotsAfter,
              });
            }
          }
        }
      },
      { timeout: 15_000, maxWait: 10_000 },
    );
  }

  /**
   * Cuenta CON renovaciones: "Editar" cambia la compra VIGENTE (la que cubre hoy: la última cuya fecha de inicio
   * ya llegó; la inicial si ninguna empezó, la última si todo ya venció) y las renovaciones posteriores se
   * recorren en cadena (cada una empieza donde termina la anterior, o en su fecha de compra si es posterior).
   * Las compras anteriores no se tocan. El corte de la cuenta pasa a ser el fin de la última.
   */
  private async reschedule(
    tx: Prisma.TransactionClient,
    id: number,
    cur: any,
    dto: UpdateStreamingAccountDto,
    newPurchaseInput: Date | undefined,
    today: Date,
  ) {
    const rens = await tx.$queryRaw<any[]>`
      SELECT id, purchase_date AS "purchaseDate", period_start AS "start", period_end AS "end",
             duration_days AS days, total_cost::text AS cost, registered_on AS "registeredOn"
        FROM account_renewals
       WHERE account_id = ${id} AND archived_at IS NULL
       ORDER BY id`;
    type Seg = {
      id: number | null;
      purchaseDate: Date;
      start: Date;
      end: Date;
      days: number;
      cost: string;
      registeredOn: Date;
    };
    const segs: Seg[] = [
      {
        id: null,
        purchaseDate: cur.purchaseDate,
        start: cur.purchaseDate,
        end: addDaysUTC(cur.purchaseDate, cur.durationDays),
        days: cur.durationDays,
        cost: cur.totalCost,
        registeredOn: cur.registeredOn,
      },
      ...rens,
    ];
    const orig = segs.map((s) => ({ ...s }));

    // la vigente: la última que ya empezó (si ninguna, la inicial)
    let v = 0;
    segs.forEach((s, i) => {
      if (s.start.getTime() <= today.getTime()) v = i;
    });

    const seg = segs[v];
    const purchaseDate = newPurchaseInput ?? seg.purchaseDate;
    const start =
      v === 0
        ? purchaseDate
        : purchaseDate > segs[v - 1].end
          ? purchaseDate
          : segs[v - 1].end;
    const r = resolvePeriod(
      start,
      dto.periodMonths !== undefined
        ? { periodMonths: dto.periodMonths }
        : { durationDays: dto.durationDays ?? seg.days },
    );
    seg.purchaseDate = purchaseDate;
    seg.start = start;
    seg.end = r.cutoffDate;
    seg.days = r.durationDays;

    // las posteriores se recorren
    for (let k = v + 1; k < segs.length; k++) {
      const s = segs[k];
      s.start =
        s.purchaseDate > segs[k - 1].end ? s.purchaseDate : segs[k - 1].end;
      s.end = addDaysUTC(s.start, s.days);
    }

    for (let k = Math.max(v, 1); k < segs.length; k++) {
      const s = segs[k];
      const o = orig[k];
      if (
        s.purchaseDate.getTime() === o.purchaseDate.getTime() &&
        s.start.getTime() === o.start.getTime() &&
        s.end.getTime() === o.end.getTime() &&
        s.days === o.days &&
        segs[k - 1].end.getTime() === orig[k - 1].end.getTime()
      )
        continue;
      await tx.$executeRaw`
        UPDATE account_renewals
           SET purchase_date = ${s.purchaseDate}, period_start = ${s.start}, period_end = ${s.end},
               duration_days = ${s.days}, previous_cutoff_date = ${segs[k - 1].end}
         WHERE id = ${s.id}`;
    }

    const toLot = (x: Seg, i: number): EntryLot => ({
      key: i === 0 ? 'I' : `R${x.id}`,
      profiles: cur.profilesTotal,
      start: x.start,
      end: x.end,
      days: x.days,
      cost: new Prisma.Decimal(x.cost),
      registeredOn: x.registeredOn,
    });

    return {
      initialPurchase: segs[0].purchaseDate,
      initialDays: segs[0].days,
      cutoff: segs[segs.length - 1].end,
      lotsBefore: orig.map(toLot),
      lotsAfter: segs.map(toLot),
    };
  }
}
