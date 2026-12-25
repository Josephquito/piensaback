import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateSupplierDto } from './dto/create-supplier.dto';
import { UpdateSupplierDto } from './dto/update-supplier.dto';
import {
  SupplierQueryDto,
  SupplierSortBy,
  SupplierSortOrder,
} from './dto/supplier-query.dto';
import { GoogleAuthService } from '../google/google-auth.service';
import { GoogleContactsService } from '../google/google-contacts.service';

/**
 * Proveedores. Una sola sentencia SQL por operación (ver docs/06-rendimiento.md).
 * Ya NO existe saldo: el "histórico de compras" se calcula desde las cuentas asignadas
 * (suma de `total_cost`, primera y última compra, cuentas activas). Ver docs/modulos/proveedores.md.
 */

const COLS = Prisma.sql`s.id, s.name, s.contact, s.notes,
  s.created_at AS "createdAt", s.updated_at AS "updatedAt"`;

/**
 * Resumen de compras del proveedor (una fila por proveedor, calculada solo para las filas devueltas).
 * Compras = la compra inicial de cada cuenta del proveedor + sus RENOVACIONES (`account_renewals`,
 * cada una cuenta como una compra más, al proveedor con el que se hizo).
 */
const STATS_LATERAL = Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT COUNT(*) FILTER (WHERE a.status = 'ACTIVE')::int AS "activeAccounts",
           COUNT(*)::int AS "totalAccounts",
           MIN(a.purchase_date) AS "accFirst",
           MAX(a.purchase_date) AS "accLast",
           COALESCE(SUM(a.total_cost), 0) AS "accCost"
      FROM streaming_accounts a
     WHERE a.supplier_id = s.id AND a.company_id = s.company_id
  ) sa ON true
  LEFT JOIN LATERAL (
    SELECT MIN(r.purchase_date) AS "renFirst", MAX(r.purchase_date) AS "renLast",
           COALESCE(SUM(r.total_cost), 0) AS "renCost", COUNT(*)::int AS "renewals"
      FROM account_renewals r
     WHERE r.supplier_id = s.id AND r.company_id = s.company_id
  ) sr ON true
  LEFT JOIN LATERAL (
    SELECT sa."activeAccounts", sa."totalAccounts",
           LEAST(sa."accFirst", sr."renFirst") AS "firstPurchaseAt",
           GREATEST(sa."accLast", sr."renLast") AS "lastPurchaseAt",
           (sa."accCost" + sr."renCost")::text AS "totalPurchased"
  ) st ON true`;
const STATS_COLS = Prisma.sql`st."activeAccounts", st."totalAccounts", st."firstPurchaseAt",
  st."lastPurchaseAt", st."totalPurchased"`;

/** Orden permitido → expresión SQL (lista blanca; nunca se interpola texto del usuario). */
const SORT_SQL: Record<SupplierSortBy, string> = {
  [SupplierSortBy.NAME]: 's.name',
  [SupplierSortBy.LAST_PURCHASE_AT]: 'st."lastPurchaseAt"',
  [SupplierSortBy.ACTIVE_ACCOUNTS]: 'st."activeAccounts"',
  [SupplierSortBy.TOTAL_PURCHASED]: 'COALESCE(st."totalPurchased"::numeric, 0)',
  [SupplierSortBy.CREATED_AT]: 's.created_at',
};

/** Escapa % _ \ para usar el texto del usuario dentro de ILIKE. */
const escapeLike = (v: string) => v.replace(/[\\%_]/g, (m) => `\\${m}`);

/** ¿El error de Prisma ($queryRaw) es esta violación de Postgres? 23505 = único, 23503 = llave foránea. */
const pgCode = (e: any): string | undefined => e?.meta?.code ?? e?.code;

const DUPLICADO = 'Ya existe un proveedor con ese nombre en esta empresa.';

type Fila = {
  id: number;
  name: string;
  contact: string;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
};
type Stats = {
  activeAccounts: number;
  totalAccounts: number;
  firstPurchaseAt: Date | null;
  lastPurchaseAt: Date | null;
  totalPurchased: string;
};

@Injectable()
export class SuppliersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly googleAuth: GoogleAuthService,
    private readonly googleContacts: GoogleContactsService,
  ) {}

  // ─── Google sync helper ────────────────────────────────────────────

  private async getGoogleContext(companyId: number) {
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: {
        googleConnected: true,
        googleGroupSuppliers: true,
      },
    });
    if (!company?.googleConnected) return null;
    const accessToken = await this.googleAuth.getAccessToken(companyId);
    return { accessToken, groupResourceName: company.googleGroupSuppliers };
  }

  // ─── Lectura ───────────────────────────────────────────────────────

  /** Lista paginada con búsqueda y orden. Página + total en paralelo (1 viaje de espera). */
  async findAll(companyId: number, query: SupplierQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const q = query.search?.trim();
    const where = q
      ? Prisma.sql`s.company_id = ${companyId} AND (
          s.name ILIKE ${`%${escapeLike(q)}%`}
          OR s.contact ILIKE ${`%${escapeLike(q.replace(/\s+/g, ''))}%`})`
      : Prisma.sql`s.company_id = ${companyId}`;

    const sortCol =
      SORT_SQL[query.sortBy ?? SupplierSortBy.NAME] ?? SORT_SQL.name;
    const dir = query.sortOrder === SupplierSortOrder.DESC ? 'DESC' : 'ASC';
    // Sin compras (NULL) siempre al final; desempate estable por nombre e id
    const orderBy = Prisma.raw(
      `${sortCol} ${dir} NULLS LAST, s.name ASC, s.id ASC`,
    );

    const [rows, count] = await Promise.all([
      this.prisma.$queryRaw<(Fila & Stats)[]>`
        SELECT ${COLS}, ${STATS_COLS}
          FROM suppliers s ${STATS_LATERAL}
         WHERE ${where}
         ORDER BY ${orderBy}
         LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
      this.prisma.$queryRaw<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM suppliers s WHERE ${where}`,
    ]);
    const total = count[0]?.n ?? 0;

    return {
      data: rows,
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

  /** Lista liviana (id, nombre, contacto) para los selectores de otras pantallas. 1 viaje. */
  async options(companyId: number) {
    return this.prisma.$queryRaw<
      { id: number; name: string; contact: string }[]
    >`
      SELECT s.id, s.name, s.contact FROM suppliers s
       WHERE s.company_id = ${companyId} ORDER BY s.name ASC`;
  }

  async findOne(id: number, companyId: number) {
    const rows = await this.prisma.$queryRaw<(Fila & Stats)[]>`
      SELECT ${COLS}, ${STATS_COLS}
        FROM suppliers s ${STATS_LATERAL}
       WHERE s.id = ${id} AND s.company_id = ${companyId}`;
    if (!rows[0]) throw new NotFoundException('Proveedor no encontrado.');
    return rows[0];
  }

  /** Cuentas del proveedor (todas, de la más reciente a la más antigua). Existencia + cuentas en paralelo. */
  async accountsBySupplier(id: number, companyId: number) {
    const [existe, cuentas] = await Promise.all([
      this.prisma.$queryRaw<{ id: number }[]>`
        SELECT id FROM suppliers WHERE id = ${id} AND company_id = ${companyId}`,
      this.prisma.$queryRaw<any[]>`
        SELECT a.id, a.email, a.purchase_date AS "purchaseDate", a.cutoff_date AS "cutoffDate",
               a.status::text AS status,
               -- lo que se le compró a ESTE proveedor: la compra inicial (si es suya) + sus renovaciones
               (CASE WHEN a.supplier_id = ${id} THEN a.total_cost ELSE 0 END
                + COALESCE(rn."cost", 0))::text AS "totalCost",
               COALESCE(rn."count", 0)::int AS renewals,
               json_build_object('id', p.id, 'name', p.name) AS platform
          FROM streaming_accounts a
          JOIN streaming_platforms p ON p.id = a.platform_id
          LEFT JOIN LATERAL (
            SELECT SUM(r.total_cost) AS "cost", COUNT(*) AS "count"
              FROM account_renewals r
             WHERE r.account_id = a.id AND r.supplier_id = ${id}) rn ON true
         WHERE a.company_id = ${companyId}
           AND (a.supplier_id = ${id} OR rn."count" > 0)
         ORDER BY a.purchase_date DESC, a.id DESC`,
    ]);
    if (!existe[0]) throw new NotFoundException('Proveedor no encontrado.');
    return cuentas;
  }

  async getAllContacts(companyId: number) {
    const suppliers = await this.prisma.$queryRaw<{ contact: string }[]>`
      SELECT contact FROM suppliers WHERE company_id = ${companyId}`;
    return {
      contacts: suppliers
        .map((s) => s.contact?.replace(/\s+/g, ''))
        .filter(Boolean),
    };
  }

  // ─── Escritura (1 sentencia cada una) ──────────────────────────────

  async create(dto: CreateSupplierDto, companyId: number) {
    const notes = dto.notes?.trim() || null;
    try {
      const rows = await this.prisma.$queryRaw<Fila[]>`
        INSERT INTO suppliers AS s (company_id, name, contact, notes, updated_at)
        VALUES (${companyId}, ${dto.name}, ${dto.contact}, ${notes}, now())
        RETURNING ${COLS}`;
      const supplier = rows[0];
      this.syncCreateToGoogle(supplier, companyId).catch(() => null);
      return supplier;
    } catch (e: any) {
      if (pgCode(e) === '23505') throw new BadRequestException(DUPLICADO);
      throw e;
    }
  }

  async update(id: number, dto: UpdateSupplierDto, companyId: number) {
    if (
      dto.name === undefined &&
      dto.contact === undefined &&
      dto.notes === undefined
    ) {
      throw new BadRequestException('No hay campos para actualizar.');
    }
    const name = dto.name ?? null;
    const contact = dto.contact ?? null;
    const notesProvided = dto.notes !== undefined;
    const notes = dto.notes?.trim() || null; // texto vacío = borrar las notas

    try {
      const rows = await this.prisma.$queryRaw<
        (Fila & { googleContactId: string | null })[]
      >`
        UPDATE suppliers s
           SET name = COALESCE(${name}::text, s.name),
               contact = COALESCE(${contact}::text, s.contact),
               notes = CASE WHEN ${notesProvided}::boolean THEN ${notes}::text ELSE s.notes END,
               updated_at = now()
         WHERE s.id = ${id} AND s.company_id = ${companyId}
        RETURNING ${COLS}, s.google_contact_id AS "googleContactId"`;
      const supplier = rows[0];
      if (!supplier) throw new NotFoundException('Proveedor no encontrado.');
      this.syncUpdateToGoogle(supplier, companyId).catch(() => null);
      const { googleContactId: _g, ...visible } = supplier;
      return visible;
    } catch (e: any) {
      if (pgCode(e) === '23505') throw new BadRequestException(DUPLICADO);
      throw e;
    }
  }

  async remove(id: number, companyId: number) {
    try {
      const rows = await this.prisma.$queryRaw<
        { id: number; googleContactId: string | null }[]
      >`
        DELETE FROM suppliers
         WHERE id = ${id} AND company_id = ${companyId}
        RETURNING id, google_contact_id AS "googleContactId"`;
      if (!rows[0]) throw new NotFoundException('Proveedor no encontrado.');
      this.syncDeleteToGoogle(rows[0].googleContactId, companyId).catch(
        () => null,
      );
      return { ok: true, deletedId: id };
    } catch (e: any) {
      if (pgCode(e) === '23503') {
        throw new BadRequestException(
          'No se puede eliminar: el proveedor tiene cuentas asociadas.',
        );
      }
      throw e;
    }
  }

  // ─── Google sync privados (en segundo plano, no bloquean la respuesta) ────

  private async syncCreateToGoogle(
    supplier: {
      id: number;
      name: string;
      contact: string;
      notes?: string | null;
    },
    companyId: number,
  ) {
    const ctx = await this.getGoogleContext(companyId);
    if (!ctx) return;

    const resourceName = await this.googleContacts.createContact(
      ctx.accessToken,
      {
        name: supplier.name,
        phone: supplier.contact,
        notes: supplier.notes ?? undefined,
      },
    );

    if (ctx.groupResourceName) {
      await this.googleContacts.addContactToGroup(
        ctx.accessToken,
        ctx.groupResourceName,
        resourceName,
      );
    }

    await this.prisma.supplier.update({
      where: { id: supplier.id },
      data: { googleContactId: resourceName },
    });
  }

  private async syncUpdateToGoogle(
    supplier: {
      googleContactId?: string | null;
      name: string;
      contact: string;
      notes?: string | null;
    },
    companyId: number,
  ) {
    if (!supplier.googleContactId) return;
    const ctx = await this.getGoogleContext(companyId);
    if (!ctx) return;

    await this.googleContacts.updateContact(
      ctx.accessToken,
      supplier.googleContactId,
      {
        name: supplier.name,
        phone: supplier.contact,
        notes: supplier.notes ?? undefined,
      },
    );
  }

  private async syncDeleteToGoogle(
    googleContactId: string | null,
    companyId: number,
  ) {
    if (!googleContactId) return;
    const ctx = await this.getGoogleContext(companyId);
    if (!ctx) return;

    await this.googleContacts.deleteContact(ctx.accessToken, googleContactId);
  }
}
