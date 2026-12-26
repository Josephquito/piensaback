/**
 * LIMPIA LAS PAUSAS VACÍAS (ventas PAUSED sin días pendientes: vencieron el mismo día que su cuenta).
 *   node scripts/limpiar-pausas-vacias.js --company 2            → SIMULACIÓN (no escribe)
 *   node scripts/limpiar-pausas-vacias.js --company 2 --apply    → aplica (una sola sentencia)
 * Regla: venta PAUSED con paused_days_left = 0 o sin dato → no se le debe nada:
 *   cuenta ACTIVE/EXPIRED/INACTIVE → la venta pasa a EXPIRED;  cuenta DELETED → la venta pasa a CLOSED.
 * Las pausas con días pendientes (> 0) NO se tocan.
 * Producción: solo con --allow-prod Y CONFIRMO_PRODUCCION=SI.
 */
const { PrismaClient } = require('@prisma/client');
const PROD_HOST = 'ep-frosty-recipe-akq3ulek';
const url = process.env.DATABASE_URL || '';
if (!url) { console.error('Falta DATABASE_URL'); process.exit(3); }
if (url.includes(PROD_HOST) && !(process.argv.includes('--allow-prod') && process.env.CONFIRMO_PRODUCCION === 'SI')) {
  console.error('ABORTADO: PRODUCCIÓN. Para correrla: --allow-prod con CONFIRMO_PRODUCCION=SI (primero sin --apply).'); process.exit(3);
}
const args = process.argv.slice(2);
const i = args.indexOf('--company'); const C = Number(i >= 0 ? args[i + 1] : 0);
if (!C) { console.error('Indica la empresa: --company <id>'); process.exit(2); }
const APPLY = args.includes('--apply');
const prisma = new PrismaClient();
const EMPTY = `s.status = 'PAUSED' AND COALESCE(s.paused_days_left, 0) = 0`;

(async () => {
  console.log(`Base: ${(url.match(/@([^/]+)/) || [])[1]} | empresa ${C} | ${APPLY ? 'APLICAR' : 'SIMULACIÓN'}\n`);
  const rows = await prisma.$queryRawUnsafe(`
    select a.status::text cuenta, case when a.status = 'DELETED' then 'CLOSED' else 'EXPIRED' end nuevo_estado, count(*)::int ventas, count(distinct a.id)::int cuentas
      from streaming_sales s join streaming_accounts a on a.id = s.account_id
     where a.company_id = ${C} and ${EMPTY} group by 1, 2 order by 1`);
  console.table(rows);
  const total = rows.reduce((n, r) => n + r.ventas, 0);
  const [unb] = await prisma.$queryRawUnsafe(`
    select count(*)::int n from streaming_accounts a
     where a.company_id = ${C} and a.status = 'DELETED'
       and exists (select 1 from streaming_sales s where s.account_id = a.id and ${EMPTY})
       and not exists (select 1 from streaming_sales s where s.account_id = a.id and s.status = 'PAUSED' and COALESCE(s.paused_days_left, 0) > 0)
       and not exists (select 1 from streaming_sales s where s.account_id = a.id and s.status = 'ACTIVE' and s.cutoff_date::date >= current_date)`);
  const [still] = await prisma.$queryRawUnsafe(`
    select count(distinct a.id)::int n from streaming_accounts a join streaming_sales s on s.account_id = a.id
     where a.company_id = ${C} and a.status = 'DELETED' and s.status = 'PAUSED' and COALESCE(s.paused_days_left, 0) > 0`);
  console.log(`Ventas a limpiar: ${total}`);
  console.log(`Cuentas eliminadas que se pueden volver a registrar después de limpiar (hoy bloqueadas solo por pausas vacías): ${unb.n}`);
  console.log(`Cuentas eliminadas que seguirán bloqueadas (pausa con días pendientes de verdad): ${still.n}`);
  if (!APPLY) { console.log('\nSIMULACIÓN: no se escribió nada. Para aplicar: --apply'); await prisma.$disconnect(); return; }

  const n = await prisma.$executeRawUnsafe(`
    UPDATE streaming_sales s SET
      status = (CASE WHEN a.status = 'DELETED' THEN 'CLOSED' ELSE 'EXPIRED' END)::"SaleStatus",
      paused_at = NULL, paused_days_left = NULL, credit_amount = NULL, updated_at = now()
     FROM streaming_accounts a
    WHERE a.id = s.account_id AND a.company_id = ${C} AND ${EMPTY}`);
  console.log(`\nLISTO: ${n} ventas actualizadas.`);
  const [left] = await prisma.$queryRawUnsafe(`select count(*)::int n from streaming_sales s join streaming_accounts a on a.id = s.account_id where a.company_id = ${C} and ${EMPTY}`);
  console.log(`Pausas vacías que quedan: ${left.n}`);
  await prisma.$disconnect();
})().catch(async (e) => { console.error('ERROR:', e.message); await prisma.$disconnect(); process.exit(1); });
