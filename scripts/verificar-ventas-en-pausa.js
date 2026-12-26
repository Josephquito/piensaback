#!/usr/bin/env node
/**
 * Verifica el PANEL DE VENTAS EN PAUSA y el "vaciar perfil" sobre ventas pausadas de cuentas eliminadas/vencidas.
 * Base de DESARROLLO, plataforma aislada "ZZ-VERIF-PAUSADAS" que se borra al final.
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/verificar-ventas-en-pausa.js [companyId=2]
 */
const HOSTS_PRODUCCION = ['ep-frosty-recipe-akq3ulek'];
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL (usa . ./.env.dev)'); process.exit(2); }
if (HOSTS_PRODUCCION.some((h) => process.env.DATABASE_URL.includes(h))) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
require('reflect-metadata');
const { PrismaClient } = require('@prisma/client');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');
const { KardexService } = require('../dist/src/kardex/kardex.service');
const { StreamingAccountsService } = require('../dist/src/streaming-account/streaming-accounts.service');
const { StreamingSalesService } = require('../dist/src/streaming-sales/streaming-sales.service');
const { StreamingSalePausedService } = require('../dist/src/streaming-sales/streaming-sale-paused.service');
const { PausedSalesQueryDto } = require('../dist/src/streaming-sales/dto/paused-sales-query.dto');

const company = Number(process.argv[2] ?? 2);
const prisma = new PrismaClient();
const kardexSvc = new KardexService(prisma);
const accSvc = new StreamingAccountsService(prisma, kardexSvc);
const sales = new StreamingSalesService(prisma, kardexSvc, { emit() {} });
const panel = new StreamingSalePausedService(prisma);
let ok = 0, fail = 0;
const t = (n, c, x = '') => { if (c) ok++; else { fail++; console.log('  ✗', n, x); } };
const rechaza = async (n, fn, st, txt) => { try { await fn(); t(n, false, '(no lanzó)'); } catch (e) { t(n, e.status === st && (!txt || String(e.message).includes(txt)), `(status ${e.status}: ${e.message})`); } };
const D = (s) => new Date(s + 'T00:00:00Z');
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const HOY = D(iso(new Date()));
let seq = 0, PLAT, SUP, cliA, cliB;
const nueva = (o = {}) => accSvc.create({ platformId: PLAT, supplierId: SUP, email: `zz-pausadas-${Date.now()}-${seq++}@x.com`, password: 'clave', profilesTotal: 5, purchaseDate: iso(HOY), periodMonths: 1, totalCost: '12', ...o }, company, HOY);
const perfil = (id, n) => prisma.accountProfile.findFirst({ where: { accountId: id, profileNo: n } });
const venta = async (acc, n, o = {}) => {
  const pf = await perfil(acc.id, n);
  await prisma.accountProfile.update({ where: { id: pf.id }, data: { status: 'SOLD' } });
  return prisma.streamingSale.create({ data: { companyId: company, platformId: PLAT, accountId: acc.id, profileId: pf.id, customerId: (o.cli ?? cliA).id, accountEmailSnapshot: acc.email, profileNoSnapshot: n, salePrice: '30', saleDate: HOY, daysAssigned: 30, cutoffDate: addDays(HOY, 10), costAtSale: '1', dailyCost: '0.04', status: 'ACTIVE', ...o.data } });
};
const pausada = (acc, n, dias = 10, o = {}) => venta(acc, n, { ...o, data: { status: 'PAUSED', pausedAt: new Date(), pausedDaysLeft: dias, creditAmount: String(dias), ...(o.data ?? {}) } });
const setAcc = (id, st) => prisma.$executeRawUnsafe(`update streaming_accounts set status=$1::"StreamingAccountStatus" where id=$2`, st, id);
const sv = async (id) => (await prisma.$queryRawUnsafe(`select status::text s, paused_days_left pd, credit_amount cr, paused_at pa from streaming_sales where id=$1`, id))[0];
const ps = async (id) => (await prisma.$queryRawUnsafe(`select status::text s from account_profiles where id=$1`, id))[0]?.s;
const stock = async () => { const [i] = await prisma.$queryRawUnsafe(`select stock from cost_items where platform_id=$1`, PLAT); return i ? i.stock : 0; };
const nMov = async () => (await prisma.$queryRawUnsafe(`select count(*)::int n from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT))[0].n;
const sumMov = async () => (await prisma.$queryRawUnsafe(`select coalesce(sum(case when type='IN' then qty when type in ('OUT','ADJUST') then -qty end),0)::int s from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT))[0].s;
const dtoCheck = (b) => validate(plainToInstance(PausedSalesQueryDto, b), { whitelist: true, forbidNonWhitelisted: true });

(async () => {
  console.log('— DTO');
  t('filtros válidos', (await dtoCheck({ search: 'x', accountStatus: 'DELETED', platformId: '3', replaced: 'true', page: '2', limit: '20' })).length === 0);
  t('estado de cuenta inválido → rechazado', (await dtoCheck({ accountStatus: 'CLOSED' })).length > 0);
  t('limit 500 → rechazado', (await dtoCheck({ limit: '500' })).length > 0);

  PLAT = (await prisma.streamingPlatform.create({ data: { companyId: company, name: 'ZZ-VERIF-PAUSADAS' } })).id;
  SUP = (await prisma.$queryRawUnsafe(`select id from suppliers where company_id=$1 order by id limit 1`, company))[0].id;
  cliA = await prisma.customer.create({ data: { companyId: company, name: 'ZZ-VERIF cliente A', contact: 'zz-pausa-a-' + Date.now() } });
  cliB = await prisma.customer.create({ data: { companyId: company, name: 'ZZ-VERIF cliente B', contact: 'zz-pausa-b-' + Date.now() } });

  console.log('— Vaciar una pausa de una cuenta ELIMINADA (el caso del panel)');
  const del = await nueva({ email: 'zz-pausadas-del@x.com' });
  const vDel = await pausada(del, 1, 10);
  await setAcc(del.id, 'DELETED');
  const stock0 = await stock(), mov0 = await nMov();
  const r = await sales.empty(vDel.id, company, HOY);
  const s1 = await sv(vDel.id);
  t('la venta queda CLOSED y sin datos de pausa', r.status === 'CLOSED' && s1.s === 'CLOSED' && s1.pd === null && s1.cr === null && s1.pa === null, JSON.stringify(s1));
  t('el perfil de la cuenta eliminada queda libre', (await ps(vDel.profileId)) === 'AVAILABLE');
  t('el kardex NO recibe días de una cuenta eliminada', (await stock()) === stock0 && (await nMov()) === mov0, `(${stock0}→${await stock()}, movs ${mov0}→${await nMov()})`);
  await rechaza('cerrarla otra vez → 400', () => sales.empty(vDel.id, company, HOY), 400, 'no se puede vaciar');

  console.log('— Cuenta vencida / inactiva');
  const exp = await nueva({ email: 'zz-pausadas-exp@x.com' });
  const vExp = await pausada(exp, 1, 7);
  await setAcc(exp.id, 'EXPIRED');
  const st1 = await stock();
  await sales.empty(vExp.id, company, HOY);
  t('vencida: venta cerrada, perfil BLOQUEADO, kardex intacto', (await sv(vExp.id)).s === 'CLOSED' && (await ps(vExp.profileId)) === 'BLOCKED' && (await stock()) === st1);
  const ina = await nueva({ email: 'zz-pausadas-ina@x.com' });
  const vIna = await pausada(ina, 1, 7);
  await setAcc(ina.id, 'INACTIVE');
  const st1b = await stock(); // después de crear la cuenta (que sí suma stock)
  await sales.empty(vIna.id, company, HOY);
  t('inactiva: venta cerrada, perfil BLOQUEADO, kardex intacto', (await sv(vIna.id)).s === 'CLOSED' && (await ps(vIna.profileId)) === 'BLOCKED' && (await stock()) === st1b);

  console.log('— Cuenta activa (sí devuelve los días al inventario)');
  const act = await nueva({ email: 'zz-pausadas-act@x.com' });
  const vAct = await pausada(act, 1, 12);
  const st2 = await stock();
  await sales.empty(vAct.id, company, HOY);
  t('activa: perfil libre y +12 días al kardex', (await ps(vAct.profileId)) === 'AVAILABLE' && (await stock()) - st2 === 12, `(Δ ${(await stock()) - st2})`);

  console.log('— Casos raros');
  const sh = await nueva({ email: 'zz-pausadas-share@x.com' });
  const vOld = await pausada(sh, 1, 5);
  await setAcc(sh.id, 'DELETED');
  const otra = await prisma.streamingSale.create({ data: { companyId: company, platformId: PLAT, accountId: sh.id, profileId: vOld.profileId, customerId: cliB.id, accountEmailSnapshot: sh.email, profileNoSnapshot: 1, salePrice: '30', saleDate: HOY, daysAssigned: 30, cutoffDate: addDays(HOY, 20), costAtSale: '1', dailyCost: '0.04', status: 'ACTIVE' } });
  await sales.empty(vOld.id, company, HOY);
  t('perfil usado por otra venta abierta → no se libera', (await ps(vOld.profileId)) === 'SOLD' && (await sv(vOld.id)).s === 'CLOSED' && (await sv(otra.id)).s === 'ACTIVE');
  await prisma.streamingSale.update({ where: { id: otra.id }, data: { status: 'CLOSED' } }); // que no cuente como "otra venta activa" más abajo
  const sinPerfil = await nueva({ email: 'zz-pausadas-sinperfil@x.com' });
  const vNP = await pausada(sinPerfil, 1, 4);
  await prisma.$executeRawUnsafe(`update streaming_sales set profile_id = null where id = $1`, vNP.id);
  await setAcc(sinPerfil.id, 'DELETED');
  await sales.empty(vNP.id, company, HOY);
  t('venta sin perfil (borrado) → se cierra igual', (await sv(vNP.id)).s === 'CLOSED');
  await rechaza('venta que no existe → 404', () => sales.empty(999999999, company, HOY), 404);
  const cerr = await nueva({ email: 'zz-pausadas-cerr@x.com' });
  const vC = await venta(cerr, 1, { data: { status: 'CLOSED' } });
  await rechaza('venta ya cerrada → 400', () => sales.empty(vC.id, company, HOY), 400, 'no se puede vaciar');

  console.log('— Panel: listado');
  // preparo 4 pausas reales: 2 en cuenta eliminada (una con reemplazo), 1 vencida, 1 activa
  const pd = await nueva({ email: 'zz-pausadas-panel-del@x.com' });
  const p1 = await pausada(pd, 1, 20, { cli: cliA });
  const p2 = await pausada(pd, 2, 15, { cli: cliB });
  await setAcc(pd.id, 'DELETED');
  const reemplazo = await nueva({ email: 'zz-pausadas-panel-nueva@x.com' });
  await venta(reemplazo, 1, { cli: cliA });                       // cliA ya tiene otra venta ACTIVA en la plataforma → probable reemplazo
  const pe = await nueva({ email: 'zz-pausadas-panel-exp@x.com' });
  await pausada(pe, 1, 9, { cli: cliB });
  await setAcc(pe.id, 'EXPIRED');
  const pa = await nueva({ email: 'zz-pausadas-panel-act@x.com' });
  await pausada(pa, 1, 3, { cli: cliB });

  const all = await panel.list(company, { platformId: PLAT });
  t('lista las 4 pausas (las ya cerradas no)', all.total === 4 && all.items.length === 4, `(${all.total})`);
  t('primero las de cuentas eliminadas', all.items[0].accountStatus === 'DELETED' && all.items[1].accountStatus === 'DELETED' && all.items[2].accountStatus !== 'DELETED');
  t('resumen: días y crédito', all.totalDays === 20 + 15 + 9 + 3 && Number(all.totalCredit) === 47, `(${all.totalDays}, ${all.totalCredit})`);
  t('contadores por estado de cuenta', all.byAccountStatus.DELETED === 2 && all.byAccountStatus.EXPIRED === 1 && all.byAccountStatus.ACTIVE === 1, JSON.stringify(all.byAccountStatus));
  const it = all.items.find((x) => x.id === p1.id);
  t('trae cuenta, cliente, perfil, días y crédito', it.accountEmail === 'zz-pausadas-panel-del@x.com' && it.customerName === 'ZZ-VERIF cliente A' && it.profileNo === 1 && it.daysLeft === 20 && Number(it.credit) === 20 && it.platformName === 'ZZ-VERIF-PAUSADAS', JSON.stringify(it));
  t('marca el reemplazo: el cliente ya tiene otra venta activa', it.otherCount === 1 && it.otherEmail === 'zz-pausadas-panel-nueva@x.com', JSON.stringify([it.otherCount, it.otherEmail]));
  t('el que no tiene otra venta activa sale sin marca', all.items.find((x) => x.id === p2.id).otherCount === 0);
  const sel = await panel.list(company, { platformId: PLAT, accountStatus: 'DELETED' });
  t('filtro por cuenta eliminada → 2', sel.total === 2 && sel.items.every((x) => x.accountStatus === 'DELETED'));
  t('…y los contadores por estado no se mueven con ese filtro', sel.byAccountStatus.EXPIRED === 1 && sel.byAccountStatus.ACTIVE === 1);
  const rep = await panel.list(company, { platformId: PLAT, replaced: true });
  t('filtro "ya tiene otra venta activa" → solo la del reemplazo', rep.total === 1 && rep.items[0].id === p1.id && rep.replacedCount === 1, `(${rep.total}, ${rep.replacedCount})`);
  const bus = await panel.list(company, { platformId: PLAT, search: 'cliente b' });
  t('búsqueda por cliente', bus.total === 3 && bus.items.every((x) => x.customerName === 'ZZ-VERIF cliente B'));
  t('búsqueda por correo de la cuenta', (await panel.list(company, { platformId: PLAT, search: 'panel-exp' })).total === 1);
  t('búsqueda sin resultados', (await panel.list(company, { platformId: PLAT, search: 'no-existe-xyz' })).total === 0);
  const pg = await panel.list(company, { platformId: PLAT, limit: 3, page: 2 });
  t('paginación', pg.items.length === 1 && pg.total === 4 && pg.page === 2);
  t('con el comodín % en la búsqueda no se cuela todo', (await panel.list(company, { platformId: PLAT, search: '%' })).total === 0);

  console.log('— Cerrar desde el panel y reactivar la cuenta');
  await sales.empty(p1.id, company, HOY);
  await sales.empty(p2.id, company, HOY);
  const desp = await panel.list(company, { platformId: PLAT, accountStatus: 'DELETED' });
  t('al vaciarlas desaparecen del panel', desp.total === 0);
  const emailPd = (await prisma.streamingAccount.findUnique({ where: { id: pd.id } })).email;
  const rev = await accSvc.create({ platformId: PLAT, supplierId: SUP, email: emailPd, password: 'x', profilesTotal: 5, purchaseDate: iso(HOY), periodMonths: 1, totalCost: '12' }, company, HOY);
  t('y la cuenta eliminada ya se puede volver a registrar', rev.id === pd.id);

  console.log('— Kardex consistente');
  t('stock = suma de movimientos', (await stock()) === (await sumMov()), `(${await stock()} vs ${await sumMov()})`);
})().catch((e) => { fail++; console.log('ERROR INESPERADO', e); }).finally(async () => {
  try {
    await prisma.$executeRawUnsafe(`delete from streaming_sales where platform_id=$1`, PLAT);
    await prisma.$executeRawUnsafe(`delete from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT);
    await prisma.$executeRawUnsafe(`delete from cost_items where platform_id=$1`, PLAT);
    await prisma.$executeRawUnsafe(`delete from account_reactivation_history where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
    await prisma.$executeRawUnsafe(`delete from account_profiles where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
    await prisma.$executeRawUnsafe(`delete from streaming_accounts where platform_id=$1`, PLAT);
    await prisma.streamingPlatform.delete({ where: { id: PLAT } });
    await prisma.customer.deleteMany({ where: { name: { startsWith: 'ZZ-VERIF cliente ' }, contact: { startsWith: 'zz-pausa-' } } });
  } catch (e) { console.log('Limpieza con problemas:', e.message); }
  const restos = await prisma.streamingPlatform.count({ where: { name: 'ZZ-VERIF-PAUSADAS' } });
  console.log(`\n${ok} correctas, ${fail} con fallo | restos de prueba: ${restos}`);
  await prisma.$disconnect(); process.exit(fail ? 1 : 0);
});
