import { Prisma } from '@prisma/client';

/**
 * Qué pasa con los perfiles y las ventas cuando una cuenta cambia entre vigente y vencida.
 * Es lo mismo que hace el proceso diario (`streaming-account-scheduler`) y lo que hacía renovar, pero
 * al instante. Lo usan: editar cuenta (cambia el corte) y renovar.
 * `todayStr` = 'YYYY-MM-DD' del usuario.
 */
type Tx = Prisma.TransactionClient;

/** ACTIVA → VENCIDA: ventas ACTIVE con días por delante → PAUSED (con sus días y crédito); las que ya no tienen
 *  días (su corte es hoy o ya pasó) → EXPIRED, no PAUSED: una pausa sin días no le debe nada al cliente.
 *  Los perfiles libres pasan a BLOCKED. */
export async function pauseAccountSalesAndBlockProfiles(
  tx: Tx,
  accountId: number,
  todayStr: string,
): Promise<void> {
  await tx.$executeRaw`
    WITH paused AS (
      UPDATE streaming_sales s SET
        status = 'PAUSED', paused_at = now(),
        paused_days_left = s.cutoff_date::date - ${todayStr}::date,
        credit_amount = ROUND(s.sale_price / GREATEST(COALESCE(s.days_assigned, 1), 1)
                              * (s.cutoff_date::date - ${todayStr}::date), 4),
        updated_at = now()
      WHERE s.account_id = ${accountId} AND s.status = 'ACTIVE'
        AND s.cutoff_date::date > ${todayStr}::date),
    expired AS (
      UPDATE streaming_sales s SET status = 'EXPIRED', updated_at = now()
      WHERE s.account_id = ${accountId} AND s.status = 'ACTIVE'
        AND s.cutoff_date::date <= ${todayStr}::date)
    UPDATE account_profiles SET status = 'BLOCKED', updated_at = now()
     WHERE account_id = ${accountId} AND status = 'AVAILABLE'`;
}

/** VENCIDA → VIGENTE: perfiles BLOCKED → AVAILABLE y ventas PAUSED → ACTIVE con su corte intacto
 *  (la renovación del cliente queda PENDING si su corte es hoy). */
export async function resumeAccountSalesAndUnblockProfiles(
  tx: Tx,
  accountId: number,
  todayStr: string,
): Promise<void> {
  await tx.$executeRaw`
    WITH resumed AS (
      UPDATE streaming_sales s SET
        status = 'ACTIVE', paused_at = NULL, paused_days_left = NULL, credit_amount = NULL,
        renewal_status = CASE WHEN s.cutoff_date::date = ${todayStr}::date
                              THEN 'PENDING'::"RenewalMessageStatus"
                              ELSE 'NOT_APPLICABLE'::"RenewalMessageStatus" END,
        updated_at = now()
      WHERE s.account_id = ${accountId} AND s.status = 'PAUSED')
    UPDATE account_profiles SET status = 'AVAILABLE', updated_at = now()
     WHERE account_id = ${accountId} AND status = 'BLOCKED'`;
}

/**
 * Renombra la cuenta ELIMINADA (misma empresa y plataforma) que ocupa ese email para que otra pueda usarlo.
 * Devuelve cuántas liberó. `platformId` = plataforma destino (por defecto la de la cuenta `id`).
 */
export async function freeDeletedEmail(
  client: Tx | import('../../prisma/prisma.service').PrismaService,
  id: number,
  email: string,
  companyId: number,
  platformId?: number,
): Promise<number> {
  return client.$executeRaw`
    UPDATE streaming_accounts d
       SET email = '__deleted_' || d.id || '__' || ${email}, updated_at = now()
     WHERE d.company_id = ${companyId}
       AND d.platform_id = COALESCE(${platformId ?? null}::int, (SELECT platform_id FROM streaming_accounts WHERE id = ${id}))
       AND d.email = ${email} AND d.status = 'DELETED' AND d.id <> ${id}`;
}
