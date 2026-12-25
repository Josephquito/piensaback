import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BaseRole, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { CurrentUserJwt } from '../common/types/current-user-jwt.type';
import { CreateStreamingPlatformDto } from './dto/create-streaming-platform.dto';
import { UpdateStreamingPlatformDto } from './dto/update-streaming-platform.dto';
import { normalizePlatformName } from './platform-name.util';

/**
 * CRUD de plataformas. Una sola sentencia SQL por operación (ver docs/06-rendimiento.md):
 * cada viaje a la base cuesta ~150 ms y el ORM hacía 2-4 por operación.
 * Todo valor del usuario va como parámetro.
 */

/** Columnas de la plataforma (alias camelCase, igual que antes). */
const COLS = Prisma.sql`p.id, p.name, p.active, p.created_at AS "createdAt", p.updated_at AS "updatedAt"`;

/** ¿El error de Prisma ($queryRaw) es esta violación de Postgres? 23505 = único, 23503 = llave foránea. */
const pgCode = (e: any): string | undefined => e?.meta?.code ?? e?.code;

const DUPLICADA = 'Ya existe una plataforma con ese nombre en esta empresa.';

type Fila = {
  id: number;
  name: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
};

@Injectable()
export class StreamingPlatformsService {
  constructor(private readonly prisma: PrismaService) {}

  private assertNotEmployee(actor: CurrentUserJwt) {
    if (actor.role === BaseRole.EMPLOYEE) {
      throw new ForbiddenException('EMPLOYEE no puede gestionar plataformas.');
    }
  }

  /**
   * Lista de plataformas con cuántas cuentas VIGENTES tiene cada una (las eliminadas
   * —`DELETED`— ya no cuentan). 1 viaje.
   */
  async findAll(companyId: number) {
    const rows = await this.prisma.$queryRaw<(Fila & { accounts: number })[]>`
      SELECT ${COLS},
             (SELECT COUNT(*) FROM streaming_accounts a
               WHERE a.platform_id = p.id AND a.status <> 'DELETED')::int AS accounts
        FROM streaming_platforms p
       WHERE p.company_id = ${companyId}
       ORDER BY p.name ASC`;
    return rows.map(({ accounts, ...p }) => ({ ...p, _count: { accounts } }));
  }

  /** Detalle con conteo de cuentas vigentes y de ventas históricas. 1 viaje. */
  async findOne(id: number, companyId: number) {
    const rows = await this.prisma.$queryRaw<
      (Fila & { accounts: number; sales: number })[]
    >`
      SELECT ${COLS},
             (SELECT COUNT(*) FROM streaming_accounts a
               WHERE a.platform_id = p.id AND a.status <> 'DELETED')::int AS accounts,
             (SELECT COUNT(*) FROM streaming_sales s WHERE s.platform_id = p.id)::int AS sales
        FROM streaming_platforms p
       WHERE p.id = ${id} AND p.company_id = ${companyId}`;
    const r = rows[0];
    if (!r) throw new NotFoundException('Plataforma no encontrada.');
    const { accounts, sales, ...p } = r;
    return { ...p, _count: { accounts, streamingSales: sales } };
  }

  /** Crea la plataforma: `INSERT … RETURNING`, 1 viaje. */
  async create(
    dto: CreateStreamingPlatformDto,
    companyId: number,
    actor: CurrentUserJwt,
  ) {
    this.assertNotEmployee(actor);
    // Se vuelve a normalizar por si el DTO llegó sin transformar
    const name = normalizePlatformName(dto.name);
    if (name.length < 2)
      throw new BadRequestException(
        'El nombre debe tener al menos 2 caracteres.',
      );

    try {
      const rows = await this.prisma.$queryRaw<Fila[]>`
        INSERT INTO streaming_platforms AS p (company_id, name, active, updated_at)
        VALUES (${companyId}, ${name}, ${dto.active ?? true}, now())
        RETURNING ${COLS}`;
      return rows[0];
    } catch (e: any) {
      if (pgCode(e) === '23505') throw new BadRequestException(DUPLICADA);
      throw e;
    }
  }

  /** Edita nombre y/o estado: `UPDATE … WHERE id AND company_id RETURNING`, 1 viaje (0 filas = 404). */
  async update(
    id: number,
    dto: UpdateStreamingPlatformDto,
    companyId: number,
    actor: CurrentUserJwt,
  ) {
    this.assertNotEmployee(actor);

    if (dto.name === undefined && dto.active === undefined) {
      throw new BadRequestException('No hay campos para actualizar.');
    }
    const name =
      dto.name !== undefined ? normalizePlatformName(dto.name) : null;
    if (name !== null && name.length < 2)
      throw new BadRequestException(
        'El nombre debe tener al menos 2 caracteres.',
      );
    const active = dto.active ?? null;

    try {
      const rows = await this.prisma.$queryRaw<Fila[]>`
        UPDATE streaming_platforms p
           SET name = COALESCE(${name}::text, p.name),
               active = COALESCE(${active}::boolean, p.active),
               updated_at = now()
         WHERE p.id = ${id} AND p.company_id = ${companyId}
        RETURNING ${COLS}`;
      if (!rows[0]) throw new NotFoundException('Plataforma no encontrada.');
      return rows[0];
    } catch (e: any) {
      if (pgCode(e) === '23505') throw new BadRequestException(DUPLICADA);
      throw e;
    }
  }

  /**
   * Elimina la plataforma (`DELETE … RETURNING`, 1 viaje). La base lo impide si ya tiene
   * cuentas (aunque estén eliminadas), ventas o inventario (kardex): en ese caso se
   * recomienda desactivarla. Sus etiquetas de perfil se borran con ella (cascada).
   */
  async remove(id: number, companyId: number, actor: CurrentUserJwt) {
    this.assertNotEmployee(actor);
    try {
      const rows = await this.prisma.$queryRaw<{ id: number }[]>`
        DELETE FROM streaming_platforms
         WHERE id = ${id} AND company_id = ${companyId}
        RETURNING id`;
      if (!rows[0]) throw new NotFoundException('Plataforma no encontrada.');
      return { ok: true, deletedId: id };
    } catch (e: any) {
      if (pgCode(e) === '23503') {
        throw new BadRequestException(
          'No se puede eliminar: la plataforma ya tiene cuentas, ventas o inventario registrados. Desactívala en su lugar.',
        );
      }
      throw e;
    }
  }
}
