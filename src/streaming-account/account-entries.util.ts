import { KardexRefType, Prisma } from '@prisma/client';
import { KardexService } from '../kardex/kardex.service';

type Tx = Prisma.TransactionClient;
const DAY_MS = 86_400_000;

/**
 * ENTRADAS DE COMPRAS AL KARDEX.
 *
 * Cada compra de una cuenta (la inicial y cada renovación) es un LOTE. Un lote entra al inventario con
 *   perfiles × días que le quedan AL REGISTRARLO
 *   días = max(0, fin − max(inicio, día de registro))
 * El día del registro NO cuenta, y los días que ya pasaron antes de registrarla se pierden (comprada el 1-ene
 * y registrada el 10-ene: entran los 20 restantes). El costo diario del lote no cambia por registrar tarde:
 *   costo diario = costo del lote ÷ perfiles ÷ días totales del lote.
 *
 * Cualquier operación de compras (comprar, renovar, corregir/deshacer una renovación, editar fechas) arma los
 * lotes ANTES y DESPUÉS y publica solo la diferencia. Así el kardex no depende de que cada ruta recuerde qué
 * ajustar: las entradas salen siempre de los lotes.
 */
export type EntryLot = {
  /** 'I' = compra inicial, 'R<id>' = renovación */
  key: string;
  profiles: number;
  start: Date;
  end: Date;
  /** días totales del lote (para el costo diario) */
  days: number;
  cost: Prisma.Decimal;
  /** día en que se registró (día del usuario) */
  registeredOn: Date;
};

const dayMs = (d: Date) =>
  Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/** Días del lote que entran al inventario */
export function entryDays(l: EntryLot): number {
  const from = Math.max(dayMs(l.start), dayMs(l.registeredOn));
  return Math.max(0, Math.round((dayMs(l.end) - from) / DAY_MS));
}

/** Perfil-días que entran */
export function entryQty(l: EntryLot): number {
  return l.profiles * entryDays(l);
}

/** Costo diario por perfil del lote */
export function lotDailyCost(l: EntryLot): Prisma.Decimal {
  if (l.profiles <= 0 || l.days <= 0) return new Prisma.Decimal(0);
  return l.cost.div(l.profiles).div(l.days);
}

/**
 * Publica en el kardex lo que cambia entre los lotes de antes y de después (misma plataforma).
 *  - misma cantidad y mismo costo diario → nada
 *  - mismo costo diario → solo la diferencia (entrada o ajuste de salida)
 *  - distinto costo diario → se saca lo anterior a su costo y entra lo nuevo al suyo (valor exacto)
 * Devuelve cuántos movimientos se hicieron.
 */
export async function postEntryDelta(
  kardex: KardexService,
  tx: Tx,
  p: {
    companyId: number;
    platformId: number;
    accountId: number;
    refType: KardexRefType;
    before: EntryLot[];
    after: EntryLot[];
  },
): Promise<number> {
  const keys = new Set([
    ...p.before.map((l) => l.key),
    ...p.after.map((l) => l.key),
  ]);
  let moves = 0;
  const base = {
    companyId: p.companyId,
    platformId: p.platformId,
    refType: p.refType,
    accountId: p.accountId,
  };

  for (const key of keys) {
    const b = p.before.find((l) => l.key === key);
    const a = p.after.find((l) => l.key === key);
    const qb = b ? entryQty(b) : 0;
    const qa = a ? entryQty(a) : 0;
    const cb = b ? lotDailyCost(b) : new Prisma.Decimal(0);
    const ca = a ? lotDailyCost(a) : new Prisma.Decimal(0);
    const sameCost = cb.toDecimalPlaces(4).equals(ca.toDecimalPlaces(4));

    if (qb === qa && (sameCost || qa === 0)) continue;

    if (sameCost || qb === 0 || qa === 0) {
      // un solo movimiento: lo que entra / lo que sale, cada uno a su costo
      if (qb === 0 && qa > 0) {
        await kardex.registerIn({ ...base, qty: qa, unitCost: ca }, tx);
        moves++;
      } else if (qa === 0 && qb > 0) {
        await kardex.registerAdjustOut(
          { ...base, qty: qb, unitCost: cb, allowNegative: true },
          tx,
        );
        moves++;
      } else {
        const d = qa - qb;
        if (d > 0)
          await kardex.registerIn({ ...base, qty: d, unitCost: ca }, tx);
        else
          await kardex.registerAdjustOut(
            { ...base, qty: -d, unitCost: cb, allowNegative: true },
            tx,
          );
        moves++;
      }
    } else {
      await kardex.registerAdjustOut(
        { ...base, qty: qb, unitCost: cb, allowNegative: true },
        tx,
      );
      await kardex.registerIn({ ...base, qty: qa, unitCost: ca }, tx);
      moves += 2;
    }
  }
  return moves;
}
