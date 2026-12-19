import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, SaleStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { CurrentUserJwt } from '../common/types/current-user-jwt.type';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { FromBotCustomerDto } from './dto/from-bot-customer.dto';
import { CustomerQueryDto } from './dto/customer-query.dto';
import { GoogleAuthService } from '../google/google-auth.service';
import { GoogleContactsService } from '../google/google-contacts.service';
import { normalizeContact, phoneKey } from './phone.util';
import { computeFinance } from './customer-finance.util';
import { resolveCustomerStatus } from './customer-status.util';
import {
  CUSTOMER_COLS,
  FilaCliente,
  SALES_COUNTS_LATERAL,
  buildOrderBy,
  buildWhere,
  conEstado,
} from './customers.queries';

/** Campos del cliente que devuelven crear/editar/bot (las consultas usan CUSTOMER_COLS). */
const CUSTOMER_SELECT = {
  id: true,
  name: true,
  contact: true,
  origin: true,
  legacySource: true,
  legacySourceNote: true,
  notes: true,
  whatsappName: true,
  balance: true,
  lastPurchaseAt: true,
  lastContactAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** ¿El error de Prisma ($queryRaw) es esta violación de Postgres? 23505 = único, 23503 = llave foránea. */
const pgCode = (e: any): string | undefined => e?.meta?.code ?? e?.code;

@Injectable()
export class CustomersService {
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
        googleGroupCustomers: true,
      },
    });
    if (!company?.googleConnected) return null;
    const accessToken = await this.googleAuth.getAccessToken(companyId);
    return { accessToken, groupResourceName: company.googleGroupCustomers };
  }

  // ─── CRUD (una consulta por operación; ver docs/06-rendimiento.md) ─────────

  /** Listado paginado: filas con conteos + total, EN PARALELO (un solo viaje de espera). */
  async findAll(companyId: number, query: CustomerQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const where = buildWhere(companyId, query);

    const [rows, count] = await Promise.all([
      this.prisma.$queryRaw<FilaCliente[]>`
        SELECT ${CUSTOMER_COLS}, cnt.total, cnt.activas, cnt.pausadas, cnt.vencidas
          FROM customers c ${SALES_COUNTS_LATERAL}
         WHERE ${where}
         ORDER BY ${buildOrderBy(query)}
         LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
      this.prisma.$queryRaw<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM customers c WHERE ${where}`,
    ]);
    const total = count[0]?.n ?? 0;

    return {
      data: rows.map(conEstado),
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

  /** Detalle + sus ventas vivas, en una sola consulta. */
  async findOne(id: number, companyId: number) {
    const rows = await this.prisma.$queryRaw<
      (FilaCliente & { activeSales: any[] })[]
    >`
      SELECT ${CUSTOMER_COLS}, cnt.total, cnt.activas, cnt.pausadas, cnt.vencidas,
        COALESCE((
          SELECT json_agg(x ORDER BY x.id) FROM (
            SELECT sa.id, sa.status::text AS status, sa.sale_price::text AS "salePrice",
                   to_char(sa.cutoff_date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "cutoffDate",
                   json_build_object('id', p.id, 'name', p.name) AS platform,
                   json_build_object('profileNo', COALESCE(ap.profile_no, sa.profile_no_snapshot)) AS profile
              FROM streaming_sales sa
              JOIN streaming_platforms p ON p.id = sa.platform_id
              LEFT JOIN account_profiles ap ON ap.id = sa.profile_id
             WHERE sa.customer_id = c.id AND sa.status IN ('ACTIVE','PAUSED','EXPIRED')
          ) x), '[]'::json) AS "activeSales"
        FROM customers c ${SALES_COUNTS_LATERAL}
       WHERE c.id = ${id} AND c.company_id = ${companyId}`;
    const r = rows[0];
    if (!r) throw new NotFoundException('Cliente no encontrado.');
    const { activeSales, ...fila } = r;
    return { ...conEstado(fila), activeSales };
  }

  async create(
    dto: CreateCustomerDto,
    companyId: number,
    actor: CurrentUserJwt,
  ) {
    try {
      const rows = await this.prisma.$queryRaw<FilaCliente[]>`
        INSERT INTO customers AS c (company_id, name, contact, origin, notes, balance, created_at, updated_at)
        VALUES (${companyId}, ${dto.name}, ${normalizeContact(dto.contact)}, 'MANUAL',
                ${dto.notes ?? null}, ${dto.balance ?? null}::numeric, now(), now())
        RETURNING ${CUSTOMER_COLS}`;
      const customer = rows[0];

      this.syncCreateToGoogle(customer, companyId).catch(() => null);

      return customer;
    } catch (e: any) {
      if (pgCode(e) === '23505')
        throw new BadRequestException(
          'Ya existe un cliente con ese nombre en esta empresa.',
        );
      throw e;
    }
  }

  async update(
    id: number,
    dto: UpdateCustomerDto,
    companyId: number,
    actor: CurrentUserJwt,
  ) {
    const sets: Prisma.Sql[] = [];
    if (dto.name !== undefined) sets.push(Prisma.sql`name = ${dto.name}`);
    if (dto.contact !== undefined)
      sets.push(Prisma.sql`contact = ${normalizeContact(dto.contact)}`);
    if (dto.whatsappName !== undefined)
      sets.push(Prisma.sql`whatsapp_name = ${dto.whatsappName.trim() || null}`);
    if (dto.notes !== undefined) sets.push(Prisma.sql`notes = ${dto.notes}`);
    if (dto.balance !== undefined)
      sets.push(Prisma.sql`balance = ${dto.balance}::numeric`);
    if (!sets.length)
      throw new BadRequestException('No hay campos para actualizar.');
    sets.push(Prisma.sql`updated_at = now()`);

    try {
      // Una sola sentencia: valida que sea de la empresa, actualiza y devuelve el resultado.
      const rows = await this.prisma.$queryRaw<
        (FilaCliente & { googleContactId: string | null })[]
      >`
        UPDATE customers AS c SET ${Prisma.join(sets, ', ')}
         WHERE c.id = ${id} AND c.company_id = ${companyId}
        RETURNING ${CUSTOMER_COLS}, c.google_contact_id AS "googleContactId"`;
      const row = rows[0];
      if (!row) throw new NotFoundException('Cliente no encontrado.');

      this.syncUpdateToGoogle(row, companyId).catch(() => null);

      const { googleContactId, ...customer } = row;
      return customer;
    } catch (e: any) {
      if (pgCode(e) === '23505')
        throw new BadRequestException(
          'Ya existe un cliente con ese nombre en esta empresa.',
        );
      throw e;
    }
  }

  async remove(id: number, companyId: number, actor: CurrentUserJwt) {
    try {
      const rows = await this.prisma.$queryRaw<
        { googleContactId: string | null }[]
      >`
        DELETE FROM customers c WHERE c.id = ${id} AND c.company_id = ${companyId}
        RETURNING c.google_contact_id AS "googleContactId"`;
      if (!rows[0]) throw new NotFoundException('Cliente no encontrado.');

      this.syncDeleteToGoogle(rows[0].googleContactId, companyId).catch(
        () => null,
      );

      return { ok: true, deletedId: id };
    } catch (e: any) {
      if (pgCode(e) === '23503') {
        throw new BadRequestException(
          'No se puede eliminar: el cliente tiene ventas registradas.',
        );
      }
      throw e;
    }
  }

  // ─── Google sync privados ──────────────────────────────────────────

  /** Clientes cuyo contacto de Google se está creando ahora (evita duplicados por mensajes simultáneos). */
  private readonly googleEnCurso = new Set<number>();

  /**
   * Garantiza que el cliente tenga su contacto en Google. Idempotente y a prueba de fallos:
   *  - si ya tiene `googleContactId` no hace nada (nunca duplica);
   *  - guarda el id apenas Google crea el contacto (antes de agregarlo al grupo), así un
   *    fallo posterior no genera un segundo contacto al reintentar;
   *  - reintenta 3 veces con espera y deja el error en el log (antes se tragaba en silencio).
   * Si aun así falla, el próximo mensaje del cliente lo vuelve a intentar (ver createFromBot).
   */
  private async syncCreateToGoogle(
    customer: { id: number },
    companyId: number,
  ) {
    if (this.googleEnCurso.has(customer.id)) return;
    this.googleEnCurso.add(customer.id);
    try {
      let ultimo: any;
      for (let intento = 1; intento <= 3; intento++) {
        try {
          const ctx = await this.getGoogleContext(companyId);
          if (!ctx) return; // empresa sin Google conectado: no aplica

          const c = await this.prisma.customer.findFirst({
            where: { id: customer.id, companyId },
            select: {
              name: true,
              contact: true,
              notes: true,
              googleContactId: true,
            },
          });
          if (!c) return;

          let resourceName = c.googleContactId;
          if (!resourceName) {
            resourceName = await this.googleContacts.createContact(
              ctx.accessToken,
              {
                name: c.name,
                phone: c.contact,
                notes: c.notes ?? undefined,
              },
            );
            await this.prisma.customer.update({
              where: { id: customer.id },
              data: { googleContactId: resourceName },
            });
          }
          if (ctx.groupResourceName) {
            await this.googleContacts.addContactToGroup(
              ctx.accessToken,
              ctx.groupResourceName,
              resourceName,
            );
          }
          return;
        } catch (e: any) {
          ultimo = e;
          if (intento < 3)
            await new Promise((r) => setTimeout(r, 1000 * intento));
        }
      }
      console.error(
        `❌ Google: no se pudo crear el contacto del cliente ${customer.id}: ${ultimo?.message ?? ultimo}`,
      );
    } finally {
      this.googleEnCurso.delete(customer.id);
    }
  }

  private async syncUpdateToGoogle(
    customer: {
      googleContactId?: string | null;
      name: string;
      contact: string;
      notes?: string | null;
    },
    companyId: number,
  ) {
    if (!customer.googleContactId) return;
    const ctx = await this.getGoogleContext(companyId);
    if (!ctx) return;

    await this.googleContacts.updateContact(
      ctx.accessToken,
      customer.googleContactId,
      {
        name: customer.name,
        phone: customer.contact,
        notes: customer.notes ?? undefined,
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

  // ─── Resto de métodos ──────────────────────────────────────────────

  async getHistory(id: number, companyId: number, query: CustomerQueryDto) {
    // Cliente y ventas EN PARALELO (antes: cliente → ventas → 3 relaciones, una tras otra)
    const [customer, sales] = await Promise.all([
      this.prisma.customer.findFirst({
        where: { id, companyId },
        select: CUSTOMER_SELECT,
      }),
      this.prisma.streamingSale.findMany({
        relationLoadStrategy: 'join', // plataforma/cuenta/perfil en la MISMA consulta
        where: { customerId: id, companyId },
        orderBy: { saleDate: 'desc' },
        include: {
          platform: { select: { name: true } },
          account: { select: { email: true, status: true } },
          profile: { select: { profileNo: true } },
        },
      }),
    ]);
    if (!customer) throw new NotFoundException('Cliente no encontrado.');

    // Las métricas se calculan SIEMPRE con todas las ventas; el filtro solo recorta la lista.
    const all = sales;
    const live = all.filter((s) => s.status !== SaleStatus.CLOSED);
    const finance = computeFinance(all, customer.balance);
    const activeSales = all.filter(
      (s) => s.status === SaleStatus.ACTIVE || s.status === SaleStatus.PAUSED,
    ).length;

    // Si la cuenta o el perfil ya no existen (borrado físico), usamos
    // el snapshot congelado al momento de la venta para no perder el dato.
    const historyWithFallback = all
      .filter((s) => !query.saleStatus || s.status === query.saleStatus)
      .map((s) => ({
        ...s,
        account: s.account ?? { email: s.accountEmailSnapshot, status: null },
        profile: s.profile ?? { profileNo: s.profileNoSnapshot },
      }));

    return {
      customer: {
        id: customer.id,
        name: customer.name,
        whatsappName: customer.whatsappName,
        contact: customer.contact,
        origin: customer.origin,
        legacySource: customer.legacySource,
        legacySourceNote: customer.legacySourceNote,
        notes: customer.notes,
        balance: customer.balance,
        lastPurchaseAt: all.reduce<Date | null>(
          (m, s) => (!m || s.saleDate > m ? s.saleDate : m),
          null,
        ),
      },
      metrics: {
        totalSales: all.length,
        // Dinero (ver customer-finance.util.ts): comprado, reembolsado, saldo, neto…
        ...finance,
        // compatibilidad con el front anterior: "gastado" = consumo neto real
        totalSpent: finance.netConsumed,
        activeSales,
        ...resolveCustomerStatus(
          all.length,
          live.map((s) => s.status),
        ),
      },
      history: historyWithFallback,
    };
  }

  /** Siguiente número "Cliente N" (consulta SQL, sin cargar todos los clientes). */
  private async maxCustomerNumber(
    db: Pick<PrismaService, '$queryRaw'>,
    companyId: number,
  ): Promise<number> {
    const rows = await db.$queryRaw<{ max: bigint | null }[]>`
      SELECT MAX(SUBSTRING(LOWER(name) FROM '^cliente[[:space:]]+([0-9]+)$')::bigint) AS max
      FROM customers
      WHERE company_id = ${companyId} AND LOWER(name) ~ '^cliente[[:space:]]+[0-9]+$'`;
    return Number(rows[0]?.max ?? 0);
  }

  async getNextCustomerNumber(
    companyId: number,
  ): Promise<{ nextNumber: number; suggestedName: string }> {
    const nextNumber =
      (await this.maxCustomerNumber(this.prisma, companyId)) + 1;
    return { nextNumber, suggestedName: `Cliente ${nextNumber}` };
  }

  /** Cola en memoria por empresa: un cliente nuevo del bot a la vez, en orden de llegada. */
  private readonly botQueues = new Map<number, Promise<unknown>>();

  private enqueueBot<T>(companyId: number, task: () => Promise<T>): Promise<T> {
    const tail = this.botQueues.get(companyId) ?? Promise.resolve();
    const run = tail.then(task, task);
    const next = run.then(
      () => undefined,
      () => undefined,
    );
    this.botQueues.set(companyId, next);
    // limpia el mapa cuando la cola se vacía
    void next.then(() => {
      if (this.botQueues.get(companyId) === next)
        this.botQueues.delete(companyId);
    });
    return run;
  }

  /**
   * Crea (o reconoce) un cliente que llegó por el bot.
   *
   * COLA (dos capas):
   *  1. En memoria, por empresa: los mensajes simultáneos se atienden uno tras otro.
   *  2. En base de datos (`pg_advisory_xact_lock`): protege también si hay varias instancias del back.
   * La numeración "Cliente N" y la creación ocurren dentro de UNA transacción
   * protegida por un candado de base de datos por empresa (`pg_advisory_xact_lock`).
   * Si llegan varios mensajes a la vez, se atienden uno tras otro: nunca se calcula el
   * mismo número dos veces ni se pierde un cliente. Funciona aunque haya varias
   * instancias del back, porque el candado vive en la base de datos.
   */
  async createFromBot(dto: FromBotCustomerDto) {
    const companyId = parseInt(process.env.BOT_COMPANY_ID ?? '', 10);
    if (!Number.isInteger(companyId) || companyId <= 0) {
      // Sin empresa configurada NO se adivina: antes caía en la empresa 1 (de pruebas)
      throw new BadRequestException('BOT_COMPANY_ID no está configurado.');
    }
    const phone = normalizeContact(dto.contact);
    const key = phoneKey(phone);
    if (key.length < 7) {
      return { ok: false, reason: 'invalid_phone' };
    }
    const whatsappName = dto.name?.trim().slice(0, 120) || null;
    // Hora del mensaje: nunca en el futuro (reloj raro / dato malo)
    const ahora = new Date();
    const parsed = dto.at ? new Date(dto.at) : null;
    const at =
      parsed && !isNaN(+parsed) && parsed <= ahora ? parsed : ahora;

    // Camino rápido (el habitual: el cliente ya existe), TODO en una sola consulta:
    // descarta proveedores, lo busca por los últimos 9 dígitos, marca su último contacto y
    // mantiene al día su nombre de WhatsApp (solo si cambió; uno vacío nunca borra el que hay).
    const ya = await this.touchExisting(
      this.prisma,
      companyId,
      key,
      whatsappName,
      at,
    );
    if (ya.supplier) {
      console.log(`🚫 Proveedor ignorado en from-bot: [${phone}]`);
      return { ok: false, reason: 'supplier' };
    }
    if (ya.id) {
      // Si su contacto de Google nunca se creó (falló antes), se reintenta ahora
      if (!ya.googleContactId) {
        this.syncCreateToGoogle({ id: ya.id }, companyId).catch(() => null);
      }
      return {
        ok: true,
        created: false,
        id: ya.id,
        nameUpdated: !!ya.nameChanged,
      };
    }

    return this.enqueueBot(companyId, () =>
      this.createFromBotTurn(companyId, phone, key, whatsappName, at),
    );
  }

  /**
   * Si el cliente existe: marca `last_contact_at` y actualiza el nombre de WhatsApp. Una sola sentencia.
   * `supplier` = ese teléfono es de un proveedor (no se crea ni se toca nada).
   */
  private async touchExisting(
    db: Pick<PrismaService, '$queryRaw'>,
    companyId: number,
    key: string,
    whatsappName: string | null,
    at: Date,
  ) {
    const rows = await db.$queryRaw<
      {
        supplier: number;
        id: number | null;
        name: string | null;
        googleContactId: string | null;
        nameChanged: boolean | null;
      }[]
    >`
      WITH sup AS (
        SELECT 1 FROM suppliers
         WHERE company_id = ${companyId} AND contact LIKE ${`%${key}%`} LIMIT 1),
      ex AS (
        SELECT id, whatsapp_name, google_contact_id FROM customers
         WHERE company_id = ${companyId} AND contact LIKE ${`%${key}`}
           AND NOT EXISTS (SELECT 1 FROM sup)
         ORDER BY id LIMIT 1),
      up AS (
        UPDATE customers c SET
          last_contact_at = GREATEST(COALESCE(c.last_contact_at, ${at}::timestamptz), ${at}::timestamptz),
          whatsapp_name = COALESCE(${whatsappName}::text, c.whatsapp_name),
          updated_at = CASE WHEN ${whatsappName}::text IS NOT NULL
                             AND ${whatsappName}::text IS DISTINCT FROM c.whatsapp_name
                            THEN now() ELSE c.updated_at END
          FROM ex WHERE c.id = ex.id
        RETURNING c.id, c.name, c.google_contact_id, (ex.whatsapp_name IS DISTINCT FROM c.whatsapp_name) AS name_changed)
      SELECT (SELECT COUNT(*) FROM sup)::int AS supplier,
             (SELECT id FROM up) AS id, (SELECT name FROM up) AS name,
             (SELECT google_contact_id FROM up) AS "googleContactId",
             (SELECT name_changed FROM up) AS "nameChanged"`;
    return (
      rows[0] ?? {
        supplier: 0,
        id: null,
        name: null,
        googleContactId: null,
        nameChanged: null,
      }
    );
  }

  /** Un turno de la cola: numerar y crear dentro de una transacción con candado. */
  private async createFromBotTurn(
    companyId: number,
    phone: string,
    key: string,
    whatsappName: string | null,
    at: Date,
  ) {
    const MAX_INTENTOS = 3;
    for (let intento = 1; ; intento++) {
      try {
        const result = await this.prisma.$transaction(
          async (tx) => {
            // 1) Turno: espera a que termine el que está adentro (por empresa)
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(7001, ${companyId}::int)`;

            // 2) ¿Ya existe? Puede haberlo creado quien tenía el turno antes
            const existing = await this.touchExisting(
              tx,
              companyId,
              key,
              whatsappName,
              at,
            );
            if (existing.id) {
              return {
                created: false as const,
                id: existing.id,
                name: existing.name ?? '',
              };
            }

            // 3) Número siguiente y creación, con el candado aún tomado
            const next = (await this.maxCustomerNumber(tx, companyId)) + 1;
            const name = `Cliente ${next}`;
            const customer = await tx.customer.create({
              data: {
                companyId,
                name,
                contact: phone,
                whatsappName,
                origin: 'BOT', // lo creó el bot al escribir por WhatsApp
                lastContactAt: at, // cuándo escribió
              },
              select: { ...CUSTOMER_SELECT, id: true },
            });
            return { created: true as const, id: customer.id, name, customer };
          },
          { timeout: 15000, maxWait: 15000 },
        );

        if (!result.created) {
          console.log(`👤 Contacto ya existe: [${phone}] ${result.name}`);
          return { ok: true, created: false, id: result.id };
        }
        this.syncCreateToGoogle(result.customer, companyId).catch(() => null);
        console.log(`👤 Nuevo cliente desde bot: ${result.name} [${phone}]`);
        return { ok: true, created: true, id: result.id };
      } catch (e: any) {
        // Red de seguridad: si algo escribió el mismo nombre por fuera de la cola, reintenta con el siguiente
        if (e?.code === 'P2002' && intento < MAX_INTENTOS) continue;
        throw e;
      }
    }
  }
}
