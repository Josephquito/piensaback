import { Injectable, NotFoundException } from '@nestjs/common';
import { KardexRefType, Prisma, SaleStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { normalizeContact, phoneKey } from './phone.util';
import { resolveCustomerStatus } from './customer-status.util';
import { computeFinance } from './customer-finance.util';

const DAY = 86_400_000;
/** Días después de vencida una venta en que una recompra aún cuenta como renovación (D-2). */
export const RENEWAL_WINDOW_DAYS = 15;
/** Una compra hecha hasta N días ANTES del corte (renovación anticipada) también cuenta. */
const EARLY_RENEWAL_DAYS = 7;

const num = (v: unknown) => Number(v ?? 0);
const day = (d: Date) => d.toISOString().slice(0, 10);
const diffDays = (a: Date, b: Date) =>
  Math.round((a.getTime() - b.getTime()) / DAY);

/**
 * Perfil 360 de un cliente: todo lo que el sistema sabe de él, para el panel
 * del espejo de WhatsApp y para reportes. Contrato en docs/05-contrato-metricas-clientes.md
 */
@Injectable()
export class CustomersProfileService {
  constructor(private readonly prisma: PrismaService) {}

  /** Encuentra un cliente por teléfono (últimos 9 dígitos). Devuelve null si no existe. */
  async findByPhone(companyId: number, phone: string) {
    const key = phoneKey(phone);
    if (key.length < 7) return null;
    const matches = await this.prisma.customer.findMany({
      where: { companyId, contact: { endsWith: key } },
      select: { id: true, name: true, contact: true },
      orderBy: { id: 'asc' },
      take: 5,
    });
    if (matches.length === 0) return null;
    return {
      ...matches[0],
      phone: normalizeContact(matches[0].contact),
      // si hay más de uno es un duplicado que conviene unificar
      duplicates: matches.slice(1).map((m) => m.id),
    };
  }

  async getProfile(id: number, companyId: number, today: Date) {
    // Las 3 lecturas son independientes: van EN PARALELO, una consulta cada una
    // (antes: 6 consultas en fila, ~1 s de espera de red).
    const [customer, filas, transfersRows] = await Promise.all([
      this.prisma.customer.findFirst({
        where: { id, companyId },
        select: {
          id: true,
          name: true,
          whatsappName: true,
          contact: true,
          origin: true,
          legacySource: true,
          legacySourceNote: true,
          notes: true,
          balance: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.$queryRaw<
        {
          id: number;
          platformId: number;
          salePrice: Prisma.Decimal;
          costAtSale: Prisma.Decimal;
          saleDate: Date;
          daysAssigned: number;
          cutoffDate: Date;
          status: SaleStatus;
          pausedDaysLeft: number | null;
          creditAmount: Prisma.Decimal | null;
          creditRefunded: boolean;
          accountEmailSnapshot: string;
          profileNoSnapshot: number;
          platformName: string;
        }[]
      >`
        SELECT s.id, s.platform_id AS "platformId", s.sale_price AS "salePrice",
               s.cost_at_sale AS "costAtSale", s.sale_date AS "saleDate",
               s.days_assigned AS "daysAssigned", s.cutoff_date AS "cutoffDate",
               s.status::text AS status, s.paused_days_left AS "pausedDaysLeft",
               s.credit_amount AS "creditAmount", s.credit_refunded AS "creditRefunded",
               s.account_email_snapshot AS "accountEmailSnapshot",
               s.profile_no_snapshot AS "profileNoSnapshot", p.name AS "platformName"
          FROM streaming_sales s
          JOIN streaming_platforms p ON p.id = s.platform_id
         WHERE s.customer_id = ${id} AND s.company_id = ${companyId}
         ORDER BY s.sale_date ASC, s.id ASC`,
      // Traslados de perfil del cliente (kardex PROFILE_TRANSFER, un IN por traslado)
      this.prisma.$queryRaw<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM kardex_movements k
         WHERE k.company_id = ${companyId} AND k.type = 'IN' AND k.ref_type = 'PROFILE_TRANSFER'
           AND k.sale_id IN (SELECT id FROM streaming_sales WHERE customer_id = ${id})`,
    ]);
    if (!customer) throw new NotFoundException('Cliente no encontrado.');

    // Misma forma que antes (platform.name) para no tocar el resto del cálculo
    const sales = filas.map((f) => ({
      ...f,
      platform: { name: f.platformName },
    }));
    const transfers = transfersRows[0]?.n ?? 0;

    const live = sales.filter((s) => s.status !== SaleStatus.CLOSED);
    const status = resolveCustomerStatus(
      sales.length,
      live.map((s) => s.status),
    );

    // ── Dinero ───────────────────────────────────────────────────────────
    const paid = sales.filter((s) => num(s.salePrice) > 0);
    const finance = computeFinance(sales, customer.balance);

    // ── Renovaciones (estimadas: el sistema no enlaza una venta con la anterior) ──
    const consumed = new Set<number>();
    let renewals = 0;
    for (const s of sales) {
      const prev = sales.find(
        (p) =>
          p.id !== s.id &&
          !consumed.has(p.id) &&
          p.platformId === s.platformId &&
          p.saleDate < s.saleDate &&
          diffDays(s.saleDate, p.cutoffDate) >= -EARLY_RENEWAL_DAYS &&
          diffDays(s.saleDate, p.cutoffDate) <= RENEWAL_WINDOW_DAYS,
      );
      if (prev) {
        consumed.add(prev.id);
        renewals++;
      }
    }
    // Ventas "resueltas": ya pasó su corte + ventana, o fueron renovadas
    const resolved = sales.filter(
      (s) =>
        consumed.has(s.id) ||
        diffDays(today, s.cutoffDate) > RENEWAL_WINDOW_DAYS,
    );

    // ── Vencimientos ─────────────────────────────────────────────────────
    const withDays = live.map((s) => {
      const paused = s.status === SaleStatus.PAUSED;
      return {
        saleId: s.id,
        platform: s.platform.name,
        profileNo: s.profileNoSnapshot,
        accountEmail: s.accountEmailSnapshot,
        status: s.status,
        inReplacement: paused,
        price: num(s.salePrice),
        saleDate: day(s.saleDate),
        cutoffDate: day(s.cutoffDate),
        // pausada: los días que se le deben, no la fecha
        daysLeft: paused
          ? (s.pausedDaysLeft ?? 0)
          : diffDays(s.cutoffDate, today),
      };
    });
    const nextExpiry =
      withDays
        .filter((s) => s.status === SaleStatus.ACTIVE)
        .sort((a, b) => a.daysLeft - b.daysLeft)[0] ?? null;

    // ── Por plataforma ───────────────────────────────────────────────────
    const byPlatform = new Map<
      string,
      {
        platform: string;
        sales: number;
        spent: number;
        lastAt: Date;
        active: number;
      }
    >();
    for (const s of sales) {
      const p = byPlatform.get(s.platform.name) ?? {
        platform: s.platform.name,
        sales: 0,
        spent: 0,
        lastAt: s.saleDate,
        active: 0,
      };
      p.sales++;
      p.spent += num(s.salePrice);
      if (s.saleDate > p.lastAt) p.lastAt = s.saleDate;
      if (s.status === SaleStatus.ACTIVE || s.status === SaleStatus.PAUSED)
        p.active++;
      byPlatform.set(s.platform.name, p);
    }

    // ── Calidad del servicio ─────────────────────────────────────────────
    const pausedNow = sales.filter((s) => s.status === SaleStatus.PAUSED);
    const possibleReplacements = pausedNow.filter((p) =>
      sales.some(
        (o) =>
          o.id !== p.id &&
          o.platformId === p.platformId &&
          (o.status === SaleStatus.ACTIVE || o.status === SaleStatus.EXPIRED) &&
          o.saleDate > p.saleDate,
      ),
    ).length;
    const serviceDays = sales.reduce((a, s) => a + s.daysAssigned, 0);
    const incidents = transfers + pausedNow.length;

    const first = sales[0]?.saleDate ?? null;
    const last = sales.length ? sales[sales.length - 1].saleDate : null;
    const lastPurchase = sales.reduce<Date | null>(
      (m, s) => (!m || s.saleDate > m ? s.saleDate : m),
      null,
    );

    return {
      customer: {
        id: customer.id,
        name: customer.name,
        whatsappName: customer.whatsappName,
        contact: customer.contact,
        phone: normalizeContact(customer.contact),
        phoneKey: phoneKey(customer.contact),
        origin: customer.origin,
        legacySource: customer.legacySource,
        legacySourceNote: customer.legacySourceNote,
        notes: customer.notes,
        customerSince: customer.createdAt,
        balance: num(customer.balance),
      },
      status: status.customerStatus,
      inReplacement: status.inReplacement,
      metrics: {
        totalSales: sales.length,
        paidSales: paid.length,
        giftSales: sales.length - paid.length, // precio 0 = obsequio
        // Dinero: ver customer-finance.util.ts y docs/05 §2
        ...finance,
        totalSpent: finance.netConsumed, // compatibilidad: consumo neto real
        avgTicket: paid.length
          ? Number(
              (
                paid.reduce((a, s) => a + num(s.salePrice), 0) / paid.length
              ).toFixed(2),
            )
          : 0,
        firstPurchaseAt: first,
        lastPurchaseAt: lastPurchase, // calculado de las ventas, no del campo guardado
        daysSinceLastPurchase: lastPurchase
          ? diffDays(today, lastPurchase)
          : null,
        activeSales: live.filter((s) => s.status === SaleStatus.ACTIVE).length,
        pausedSales: pausedNow.length,
        expiredSales: live.filter((s) => s.status === SaleStatus.EXPIRED)
          .length,
        closedSales: sales.length - live.length,
        platforms: byPlatform.size,
      },
      renewals: {
        count: renewals, // estimado
        rate: resolved.length
          ? Number((renewals / resolved.length).toFixed(2))
          : null,
        windowDays: RENEWAL_WINDOW_DAYS,
        estimated: true,
      },
      service: {
        transfers,
        pausedNow: pausedNow.length,
        possibleReplacements,
        incidents,
        incidentsPer30Days: serviceDays
          ? Number(((incidents / serviceDays) * 30).toFixed(2))
          : 0,
      },
      nextExpiry,
      liveSales: withDays,
      byPlatform: [...byPlatform.values()]
        .sort((a, b) => b.spent - a.spent)
        .map((p) => ({
          ...p,
          spent: Number(p.spent.toFixed(2)),
          lastAt: day(p.lastAt),
        })),
      recentSales: [...sales]
        .reverse()
        .slice(0, 10)
        .map((s) => ({
          saleId: s.id,
          platform: s.platform.name,
          price: num(s.salePrice),
          saleDate: day(s.saleDate),
          cutoffDate: day(s.cutoffDate),
          status: s.status,
        })),
    };
  }
}
