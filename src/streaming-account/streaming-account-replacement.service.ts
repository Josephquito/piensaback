import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  DUPLICATE_ACCOUNT_MSG,
  StreamingAccountsService,
} from './streaming-accounts.service';
import { ReplaceCredentialsDto } from './dto/replace-credentials.dto';
import { freeDeletedEmail } from './account-state.util';

const pgCode = (e: any) => e?.meta?.code ?? e?.code;

/**
 * Reemplazo de credenciales: el proveedor entrega otro correo/clave para la MISMA cuenta (misma compra,
 * mismos días, mismo costo). No toca fechas, costo, perfiles ni kardex. A diferencia de "Editar", deja
 * constancia en `account_replacement_history` (credenciales anteriores, quién y cuándo).
 *
 * Reponer perfiles en otra cuenta (comprar una nueva y pasar los perfiles) NO es un reemplazo de cuenta:
 * vive en el módulo de perfiles.
 */
@Injectable()
export class StreamingAccountReplacementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounts: StreamingAccountsService,
  ) {}

  async replaceCredentials(
    id: number,
    dto: ReplaceCredentialsDto,
    companyId: number,
    userId?: number,
  ) {
    const email = dto.email.trim();
    if (email.length < 3)
      throw new BadRequestException('Email/usuario requerido.');
    const note = dto.note?.trim() ? dto.note.trim() : null;

    // Historial + cambio en UNA sola sentencia (la cuenta queda bloqueada hasta el final)
    const run = () => this.prisma.$queryRaw<{ id: number }[]>`
      WITH cur AS (
        SELECT id, company_id, email, password, total_cost, cutoff_date, supplier_id
          FROM streaming_accounts
         WHERE id = ${id} AND company_id = ${companyId} AND status <> 'DELETED'
           AND (email <> ${email} OR password <> ${dto.password})
           FOR UPDATE),
      hist AS (
        INSERT INTO account_replacement_history
          (company_id, account_id, replacement_type, old_email, old_password, old_cost,
           old_cutoff_date, old_supplier_id, note, replaced_by_user_id)
        SELECT company_id, id, 'CREDENTIALS'::"ReplacementType", email, password, total_cost,
               cutoff_date, supplier_id, ${note}::text, ${userId ?? null}::int
          FROM cur)
      UPDATE streaming_accounts a
         SET email = ${email}, password = ${dto.password}, updated_at = now()
        FROM cur WHERE a.id = cur.id
      RETURNING a.id`;

    let rows: { id: number }[];
    try {
      rows = await run();
    } catch (e: any) {
      if (pgCode(e) !== '23505') throw e;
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

    if (rows.length === 0) {
      const a = await this.prisma.streamingAccount.findFirst({
        where: { id, companyId },
        select: { status: true },
      });
      if (!a) throw new NotFoundException('Cuenta no encontrada.');
      if (a.status === 'DELETED')
        throw new BadRequestException('La cuenta está eliminada.');
      throw new BadRequestException(
        'Las credenciales nuevas son iguales a las actuales.',
      );
    }

    return this.accounts.findOne(id, companyId);
  }

  /** Cambios de credenciales de la cuenta, el más reciente primero. */
  async credentialChanges(id: number, companyId: number) {
    const rows = await this.prisma.accountReplacementHistory.findMany({
      where: { accountId: id, companyId, replacementType: 'CREDENTIALS' },
      orderBy: { replacedAt: 'desc' },
      select: {
        id: true,
        oldEmail: true,
        oldPassword: true,
        note: true,
        replacedAt: true,
        replacedByUser: { select: { id: true, nombre: true } },
      },
    });
    if (rows.length === 0) await this.accounts.findAndAssert(id, companyId);
    return rows;
  }
}
