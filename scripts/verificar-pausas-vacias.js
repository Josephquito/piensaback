#!/usr/bin/env node
/**
 * Verifica las PAUSAS VACÍAS: una venta sin días pendientes (vence el mismo día que su cuenta) no se pausa, se vence;
 * eliminar/reactivar solo se bloquean por ventas a las que todavía se les deben días. Base de DESARROLLO, plataforma
 * aislada "ZZ-VERIF-PAUSAS" que se borra al final.
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/verificar-pausas-vacias.js [companyId=2]
 */
const HOSTS_PRODUCCION = ['ep-frosty-recipe-akq3ulek'];
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL (usa . ./.env.dev)'); process.exit(2); }
if (HOSTS_PRODUCCION.some((h) => process.env.DATABASE_URL.includes(h))) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
require('reflect-metadata');
const { PrismaClient } = require('@prisma/client');
const { KardexService } = require('../dist/src/kardex/kardex.service');
const { StreamingAccountsService } = require('../dist/src/streaming-account/streaming-accounts.service');
const { StreamingAccountDeletionService } = require('../dist/src/streaming-account/streaming-account-deletion.service');
const { StreamingAccountSchedulerService } = require('../dist/src/streaming-account/streaming-account-scheduler.service');
const { pauseAccountSalesAndBlockProfiles } = require('../dist/src/streaming-account/account-state.util');

const company = Number(process.argv[2] ?? 2);
const prisma = new PrismaClient();
const kardexSvc = new KardexService(prisma);
const svc = new StreamingAccountsService(prisma, kardexSvc);
const del = new StreamingAccountDeletionService(prisma, kardexSvc, svc);
const sched = new StreamingAccountSchedulerService(prisma);
let ok = 0, fail = 0;
const t = (n, c, x = '') => { if (c) ok++; else { fail++; console.log('  ✗', n, x); } };
const rechaza = async (n, fn, st, txt) => { try { await fn(); t(n, false, '(no lanzó)'); } catch (e) { t(n, e.status === st && (!txt || String(e.message).includes(txt)), `(status ${e.status}: ${e.message})`); } };
const D = (s) => new Date(s + 'T00:00:00Z');
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const HOY = D(iso(new Date()));
let seq = 0, PLAT, SUP, customer;
const nueva = (o = {}) => svc.create({ platformId: PLAT, supplierId: SUP, email: `zz-pau-${Date.now()}-${seq++}@x.com`, password: 'clave', profilesTotal: 5, purchaseDate: iso(HOY), periodMonths: 1, totalCost: '12', ...o }, company, HOY);
const perfil = (id, n) => prisma.accountProfile.findFirst({ where: { accountId: id, profileNo: n } });
const venta = async (acc, n, cutoffOffset, extra = {}) => {
  const pf = await perfil(acc.id, n);
  await prisma.accountProfile.update({ where: { id: pf.id }, data: { status: 'SOLD' } });
  return prisma.streamingSale.create({ data: { companyId: company, platformId: PLAT, accountId: acc.id, profileId: pf.id, customerId: customer.id, accountEmailSnapshot: acc.email, profileNoSnapshot: n, salePrice: '30', saleDate: HOY, daysAssigned: 30, cutoffDate: addDays(HOY, cutoffOffset), costAtSale: '1', dailyCost: '0.03', status: 'ACTIVE', ...extra } });
};
const sv = async (id) => (await prisma.$queryRawUnsafe(`select status::text s, paused_days_left pd, credit_amount::text cr, paused_at is not null pa from streaming_sales where id=$1`, id))[0];
const ast = async (id) => (await prisma.$queryRawUnsafe(`select status::text s from streaming_accounts where id=$1`, id))[0].s;
const prof = async (id) => (await prisma.$queryRawUnsafe(`select status::text s from account_profiles where account_id=$1 order by profile_no`, id)).map((r) => r.s);
const stock = async (plat) => { const [i] = await prisma.$queryRawUnsafe(`select stock from cost_items where platform_id=$1`, plat); return i ? i.stock : 0; };
const sumMov = async (plat) => (await prisma.$queryRawUnsafe(`select coalesce(sum(case when type='IN' then qty when type in ('OUT','ADJUST') then -qty end),0)::int s from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, plat))[0].s;

(async () => {
  PLAT = (await prisma.streamingPlatform.create({ data: { companyId: company, name: 'ZZ-VERIF-PAUSAS' } })).id;
  SUP = (await prisma.$queryRawUnsafe(`select id from suppliers where company_id=$1 order by id limit 1`, company))[0].id;
  customer = await prisma.customer.create({ data: { companyId: company, name: 'ZZ-VERIF cliente pausas', contact: 'zz-pau-' + Date.now() } });

  console.log('— Función de pausa (editar/renovar): solo pausa lo que tiene días por delante');
  const a = await nueva({ email: 'zz-pau-util@x.com' });
  const v5 = await venta(a, 1, 5), vHoy = await venta(a, 2, 0), vAyer = await venta(a, 3, -3);
  await prisma.$transaction((tx) => pauseAccountSalesAndBlockProfiles(tx, a.id, iso(HOY)));
  const s5 = await sv(v5.id);
  t('con 5 días por delante → PAUSED con 5 días y su crédito', s5.s === 'PAUSED' && s5.pd === 5 && Number(s5.cr) === 5 && s5.pa === true, JSON.stringify(s5));
  const sH = await sv(vHoy.id), sA = await sv(vAyer.id);
  t('corte hoy (0 días) → EXPIRED, no pausada', sH.s === 'EXPIRED' && sH.pd === null && sH.pa === false, JSON.stringify(sH));
  t('corte ya pasado → EXPIRED, no pausada', sA.s === 'EXPIRED' && sA.pd === null, JSON.stringify(sA));
  t('los perfiles libres se bloquean y los vendidos siguen vendidos', JSON.stringify(await prof(a.id)) === JSON.stringify(['SOLD', 'SOLD', 'SOLD', 'BLOCKED', 'BLOCKED']), JSON.stringify(await prof(a.id)));

  console.log('— Proceso diario: cuenta que vence junto con su venta');
  const b = await nueva({ email: 'zz-pau-sched@x.com' });
  const bAyer = await venta(b, 1, -1), bFut = await venta(b, 2, 4);
  await prisma.streamingAccount.update({ where: { id: b.id }, data: { status: 'EXPIRED', cutoffDate: addDays(HOY, -1) } });
  await sched.pauseSalesOfExpiredAccounts();
  t('venta que vencía con la cuenta → EXPIRED (no PAUSED)', (await sv(bAyer.id)).s === 'EXPIRED', JSON.stringify(await sv(bAyer.id)));
  const sF = await sv(bFut.id);
  t('venta con 4 días por delante → PAUSED con 4 días', sF.s === 'PAUSED' && sF.pd === 4, JSON.stringify(sF));

  console.log('— Eliminar: solo bloquea lo que todavía se debe');
  const c1 = await nueva({ email: 'zz-pau-del1@x.com' });
  await venta(c1, 1, 28, { status: 'PAUSED', pausedAt: new Date(), pausedDaysLeft: 28, creditAmount: '28' });
  await rechaza('pausada con 28 días pendientes → no se puede eliminar', () => del.remove(c1.id, company, HOY), 400, 'se les deben días');
  t('y la cuenta sigue viva', (await ast(c1.id)) !== 'DELETED');
  const c2 = await nueva({ email: 'zz-pau-del2@x.com' });
  const v0 = await venta(c2, 1, -1, { status: 'PAUSED', pausedAt: new Date(), pausedDaysLeft: 0, creditAmount: '0' });
  const vN = await venta(c2, 2, -1, { status: 'PAUSED', pausedAt: new Date(), pausedDaysLeft: null });
  await del.remove(c2.id, company, HOY);
  t('pausas vacías (0 o sin dato) → se elimina y las ventas quedan CLOSED', (await ast(c2.id)) === 'DELETED' && (await sv(v0.id)).s === 'CLOSED' && (await sv(vN.id)).s === 'CLOSED');
  const c3 = await nueva({ email: 'zz-pau-del3@x.com' });
  await venta(c3, 1, 5);
  await rechaza('venta activa con días por delante → no se puede eliminar', () => del.remove(c3.id, company, HOY), 400, 'se les deben días');
  const c4 = await nueva({ email: 'zz-pau-del4@x.com' });
  const vE = await venta(c4, 1, -5, { status: 'EXPIRED' });
  await del.remove(c4.id, company, HOY);
  t('venta vencida → se elimina y se cierra', (await ast(c4.id)) === 'DELETED' && (await sv(vE.id)).s === 'CLOSED');

  console.log('— Reactivar (volver a registrar una cuenta eliminada)');
  const r1 = await prisma.streamingAccount.findUnique({ where: { id: c2.id } });
  const rev = await svc.create({ platformId: PLAT, supplierId: SUP, email: r1.email, password: 'nueva', profilesTotal: 5, purchaseDate: iso(HOY), periodMonths: 1, totalCost: '12' }, company, HOY);
  t('eliminada con pausas vacías → se reactiva (misma cuenta)', rev.id === c2.id && (await ast(c2.id)) === 'ACTIVE');
  t('sus perfiles quedan libres', (await prof(c2.id)).every((s) => s === 'AVAILABLE'));
  const d1 = await nueva({ email: 'zz-pau-rev2@x.com' });
  const vd = await venta(d1, 1, 10, { status: 'PAUSED', pausedAt: new Date(), pausedDaysLeft: 10, creditAmount: '10' });
  await prisma.streamingAccount.update({ where: { id: d1.id }, data: { status: 'DELETED' } }); // eliminada con una pausa real (como las del sistema anterior)
  const rb = { platformId: PLAT, supplierId: SUP, email: d1.email, password: 'x', profilesTotal: 5, purchaseDate: iso(HOY), periodMonths: 1, totalCost: '12' };
  await rechaza('eliminada con pausa de 10 días pendientes → no se reactiva', () => svc.create(rb, company, HOY), 400, 'se les deben días');
  await prisma.streamingSale.update({ where: { id: vd.id }, data: { status: 'CLOSED' } });
  const rev2 = await svc.create(rb, company, HOY);
  t('al cerrar esa venta ya se reactiva', rev2.id === d1.id && (await ast(d1.id)) === 'ACTIVE');

  console.log('— Kardex consistente');
  t('stock = suma de movimientos', (await stock(PLAT)) === (await sumMov(PLAT)), `(${await stock(PLAT)} vs ${await sumMov(PLAT)})`);
})().catch((e) => { fail++; console.log('ERROR INESPERADO', e); }).finally(async () => {
  try {
    await prisma.$executeRawUnsafe(`delete from streaming_sales where platform_id=$1`, PLAT);
    await prisma.$executeRawUnsafe(`delete from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT);
    await prisma.$executeRawUnsafe(`delete from cost_items where platform_id=$1`, PLAT);
    await prisma.$executeRawUnsafe(`delete from account_reactivation_history where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
    await prisma.$executeRawUnsafe(`delete from account_profiles where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
    await prisma.$executeRawUnsafe(`delete from streaming_accounts where platform_id=$1`, PLAT);
    await prisma.streamingPlatform.delete({ where: { id: PLAT } });
    await prisma.customer.deleteMany({ where: { name: 'ZZ-VERIF cliente pausas' } });
  } catch (e) { console.log('Limpieza con problemas:', e.message); }
  const restos = await prisma.streamingPlatform.count({ where: { name: 'ZZ-VERIF-PAUSAS' } });
  console.log(`\n${ok} correctas, ${fail} con fallo | restos de prueba: ${restos}`);
  await prisma.$disconnect(); process.exit(fail ? 1 : 0);
});
