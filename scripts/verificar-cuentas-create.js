#!/usr/bin/env node
/**
 * Verifica la compra de cuentas (`StreamingAccountsService.create`, período, reciclaje, historial, kardex)
 * contra la base de DESARROLLO, con una plataforma aislada "ZZ-VERIF-CUENTAS" que se borra al final.
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/verificar-cuentas-create.js [companyId=2]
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
const { CreateStreamingAccountDto } = require('../dist/src/streaming-account/dto/create-streaming-account.dto');
const U = require('../dist/src/streaming-account/account-period.util');

const company = Number(process.argv[2] ?? 2);
const prisma = new PrismaClient();
const svc = new StreamingAccountsService(prisma, new KardexService(prisma));
let ok = 0, fail = 0;
const t = (n, c, x = '') => { if (c) ok++; else { fail++; console.log('  ✗', n, x); } };
const rechaza = async (n, fn, st, txt) => { try { await fn(); t(n, false, '(no lanzó)'); } catch (e) { t(n, e.status === st && (!txt || String(e.message).includes(txt)), `(status ${e.status}: ${e.message})`); } };
const D = (s) => new Date(s + 'T00:00:00Z');
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const HOY = D(iso(new Date()));
let seq = 0;
const base = (o = {}) => ({ platformId: PLAT, supplierId: SUP, email: `zz-verif-${Date.now()}-${seq++}@x.com`, password: 'clave', profilesTotal: 5, purchaseDate: iso(HOY), periodMonths: 1, totalCost: '12', ...o });
let PLAT, SUP, SUP2;
const dtoCheck = async (body) => validate(plainToInstance(CreateStreamingAccountDto, body), { whitelist: true, forbidNonWhitelisted: true });
const kardex = async () => { const [i] = await prisma.$queryRawUnsafe(`select id, stock, avg_cost::text avg from cost_items where platform_id=$1`, PLAT); return i ?? { stock: 0, avg: '0' }; };
const movs = (accId) => prisma.$queryRawUnsafe(`select type::text type, ref_type::text ref, qty, unit_cost::text uc from kardex_movements where account_id=$1 order by id`, accId);
const perfiles = (accId) => prisma.$queryRawUnsafe(`select profile_no n, status::text s from account_profiles where account_id=$1 order by profile_no`, accId);
const fila = async (id) => (await prisma.$queryRawUnsafe(`select to_char(purchase_date,'YYYY-MM-DD') p, to_char(cutoff_date,'YYYY-MM-DD') c, duration_days d, total_cost::text cost, status::text s, supplier_id sup, notes, profiles_total pt from streaming_accounts where id=$1`, id))[0];

(async () => {
  console.log('— Período (meses de calendario y días exactos)');
  t('16-feb + 1 mes = 16-mar', iso(U.addMonthsUTC(D('2026-02-16'), 1)) === '2026-03-16');
  t('31-ene + 1 mes = 28-feb', iso(U.addMonthsUTC(D('2026-01-31'), 1)) === '2026-02-28');
  t('31-ene-2028 + 1 mes = 29-feb (bisiesto)', iso(U.addMonthsUTC(D('2028-01-31'), 1)) === '2028-02-29');
  t('31-ago + 6 meses = 28-feb', iso(U.addMonthsUTC(D('2026-08-31'), 6)) === '2027-02-28');
  t('15-dic + 2 meses cruza de año', iso(U.addMonthsUTC(D('2026-12-15'), 2)) === '2027-02-15');
  t('1 mes desde febrero dura 28 días', U.resolvePeriod(D('2026-02-01'), { periodMonths: 1 }).durationDays === 28);
  t('1 mes desde marzo dura 31 días', U.resolvePeriod(D('2026-03-01'), { periodMonths: 1 }).durationDays === 31);
  t('180 días ≠ 6 meses', U.resolvePeriod(D('2026-02-16'), { durationDays: 180 }).durationDays === 180 && iso(U.resolvePeriod(D('2026-02-16'), { durationDays: 180 }).cutoffDate) === '2026-08-15' && iso(U.resolvePeriod(D('2026-02-16'), { periodMonths: 6 }).cutoffDate) === '2026-08-16');
  t('35 días exactos', iso(U.resolvePeriod(D('2026-02-16'), { durationDays: 35 }).cutoffDate) === '2026-03-23');
  await rechaza('meses y días a la vez → 400', async () => U.resolvePeriod(HOY, { periodMonths: 1, durationDays: 30 }), 400, 'solo uno');
  await rechaza('sin período → 400', async () => U.resolvePeriod(HOY, {}), 400);
  await rechaza('período gigante → 400', async () => U.resolvePeriod(HOY, { periodMonths: 999999 }), 400, 'demasiado grande');
  await rechaza('fecha 2026-02-31 → 400', async () => U.parseDayUTC('2026-02-31', 'purchaseDate'), 400);
  await rechaza('fecha basura → 400', async () => U.parseDayUTC('mañana', 'purchaseDate'), 400);
  t('fecha ISO con hora toma solo el día', iso(U.parseDayUTC('2026-02-16T23:30:00-05:00', 'x')) === '2026-02-16');

  console.log('— DTO');
  t('DTO válido con meses', (await dtoCheck({ platformId: 1, supplierId: 1, email: 'a', password: 'b', profilesTotal: 500, periodMonths: 3, purchaseDate: '2026-01-01', totalCost: '5' })).length === 0);
  t('DTO válido con días, usuario sin @ y 500 perfiles', (await dtoCheck({ platformId: 1, supplierId: 1, email: 'usuario1', password: 'b', profilesTotal: 500, durationDays: 35, purchaseDate: '2026-01-01', totalCost: '5' })).length === 0);
  t('cutoffDate del cliente se rechaza', (await dtoCheck({ platformId: 1, supplierId: 1, email: 'a', password: 'b', profilesTotal: 1, periodMonths: 1, purchaseDate: '2026-01-01', totalCost: '5', cutoffDate: '2026-02-01' })).length > 0);
  t('periodMonths 0 → rechazado', (await dtoCheck({ platformId: 1, supplierId: 1, email: 'a', password: 'b', profilesTotal: 1, periodMonths: 0, purchaseDate: '2026-01-01', totalCost: '5' })).length > 0);
  t('profilesTotal 0 → rechazado', (await dtoCheck({ platformId: 1, supplierId: 1, email: 'a', password: 'b', profilesTotal: 0, periodMonths: 1, purchaseDate: '2026-01-01', totalCost: '5' })).length > 0);

  // ── preparación aislada ──
  PLAT = (await prisma.streamingPlatform.create({ data: { companyId: company, name: 'ZZ-VERIF-CUENTAS' } })).id;
  const sups = await prisma.$queryRawUnsafe(`select id from suppliers where company_id=$1 order by id limit 2`, company);
  SUP = sups[0].id; SUP2 = sups[1].id;
  const [otraEmp] = await prisma.$queryRawUnsafe(`select s.id sup, p.id plat from suppliers s, streaming_platforms p where s.company_id<>$1 and p.company_id<>$1 limit 1`, company);
  const customer = await prisma.customer.create({ data: { companyId: company, name: 'ZZ-VERIF cliente', contact: 'zz-verif-' + Date.now() } });
  const [usuario] = await prisma.$queryRawUnsafe(`select id from users order by id limit 1`);

  console.log('— Compra de cuenta nueva');
  const k0 = await kardex();
  const a = await svc.create(base({ email: 'zz-verif-nueva@x.com', periodMonths: 1, notes: '  nota  ' }), company, HOY, usuario.id);
  const fa = await fila(a.id);
  const esp = U.resolvePeriod(HOY, { periodMonths: 1 });
  t('estado ACTIVE y corte calculado por el back', a.status === 'ACTIVE' && fa.c === iso(esp.cutoffDate) && fa.p === iso(HOY) && fa.d === esp.durationDays, JSON.stringify(fa));
  t('fechas guardadas a medianoche UTC', fa.p === iso(HOY));
  t('forma de la respuesta igual a la de ACCOUNT_SELECT', a.platform.name === 'ZZ-VERIF-CUENTAS' && typeof a.supplier.name === 'string' && a.totalCost === '12.0000' && a.notes === 'nota' && !!a.createdAt && Array.isArray(a.profiles), JSON.stringify({ c: a.totalCost, n: a.notes }));
  t('5 perfiles 1..5 AVAILABLE', a.profiles.length === 5 && a.profiles.every((p, i) => p.profileNo === i + 1 && p.status === 'AVAILABLE' && Array.isArray(p.sales) && p.label === null));
  t('perfiles en la base', JSON.stringify((await perfiles(a.id)).map((p) => [p.n, p.s])) === JSON.stringify([1, 2, 3, 4, 5].map((n) => [n, 'AVAILABLE'])));
  const k1 = await kardex(); const m = await movs(a.id);
  const dailyEsperado = 12 / 5 / esp.durationDays;
  t('kardex: una entrada ACCOUNT_PURCHASE de perfiles × días restantes', m.length === 1 && m[0].type === 'IN' && m[0].ref === 'ACCOUNT_PURCHASE' && m[0].qty === 5 * esp.durationDays && Math.abs(Number(m[0].uc) - dailyEsperado) < 0.0001, JSON.stringify(m));
  t('kardex: el stock sube lo mismo', k1.stock - k0.stock === 5 * esp.durationDays);
  t('no existe el historial de reactivación en cuenta nueva', (await svc.reactivations(a.id, company)).length === 0);

  console.log('— Modo días exactos');
  const b = await svc.create(base({ periodMonths: undefined, durationDays: 180, profilesTotal: 2 }), company, HOY);
  const fb = await fila(b.id);
  t('180 días exactos', fb.d === 180 && fb.c === iso(addDays(HOY, 180)));

  console.log('— Cuenta vencida y que vence hoy: sin kardex');
  const ayer = iso(addDays(HOY, -31));
  const ve = await svc.create(base({ purchaseDate: ayer, periodMonths: undefined, durationDays: 30 }), company, HOY); // corte = ayer
  t('ya venció → EXPIRED', ve.status === 'EXPIRED' && (await fila(ve.id)).c === iso(addDays(HOY, -1)));
  t('vencida: sin movimiento de kardex', (await movs(ve.id)).length === 0);
  const hoyVence = await svc.create(base({ purchaseDate: iso(addDays(HOY, -30)), periodMonths: undefined, durationDays: 30 }), company, HOY);
  t('vence hoy → ACTIVE', hoyVence.status === 'ACTIVE' && (await fila(hoyVence.id)).c === iso(HOY));
  t('vence hoy: sin movimiento de kardex', (await movs(hoyVence.id)).length === 0);
  const futura = await svc.create(base({ purchaseDate: iso(addDays(HOY, 10)), periodMonths: undefined, durationDays: 30 }), company, HOY);
  t('compra con fecha futura: entra solo su período de servicio (5 × 30), no los días de espera', (await movs(futura.id))[0]?.qty === 5 * 30);

  console.log('— Muchos perfiles y textos libres');
  const t0 = performance.now();
  const g = await svc.create(base({ email: 'usuario sin arroba', profilesTotal: 500, password: 'p'.repeat(300), notes: 'n'.repeat(5000), periodMonths: undefined, durationDays: 30 }), company, HOY);
  console.log(`    (500 perfiles: ${Math.round(performance.now() - t0)} ms)`);
  const pg = await perfiles(g.id);
  t('500 perfiles numerados 1..500', g.profiles.length === 500 && pg.length === 500 && pg[0].n === 1 && pg[499].n === 500);
  t('usuario sin @, clave y notas largas', g.email === 'usuario sin arroba' && g.password.length === 300 && g.notes.length === 5000);

  console.log('— Validaciones de negocio');
  const dup = base({ email: 'zz-verif-dup@x.com' });
  const d1 = await svc.create(dup, company, HOY);
  await rechaza('mismo email en la plataforma → 400 con mensaje claro', () => svc.create(dup, company, HOY), 400, 'Ya existe una cuenta');
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='INACTIVE' where id=$1`, d1.id);
  await rechaza('también si la existente está INACTIVA → 400', () => svc.create(dup, company, HOY), 400, 'Ya existe una cuenta');
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='EXPIRED' where id=$1`, d1.id);
  await rechaza('también si está VENCIDA → 400', () => svc.create(dup, company, HOY), 400, 'Ya existe una cuenta');
  await rechaza('proveedor de otra empresa → 404', () => svc.create(base({ supplierId: otraEmp.sup }), company, HOY), 404, 'Proveedor');
  await rechaza('plataforma de otra empresa → 404', () => svc.create(base({ platformId: otraEmp.plat }), company, HOY), 404, 'Plataforma');
  await rechaza('proveedor inexistente → 404', () => svc.create(base({ supplierId: 999999999 }), company, HOY), 404);
  await rechaza('meses y días a la vez → 400', () => svc.create(base({ periodMonths: 1, durationDays: 30 }), company, HOY), 400, 'solo uno');
  await rechaza('sin período → 400', () => svc.create(base({ periodMonths: undefined }), company, HOY), 400);
  await rechaza('costo negativo → 400', () => svc.create(base({ totalCost: '-5' }), company, HOY), 400);
  await rechaza('costo basura → 400', () => svc.create(base({ totalCost: 'abc' }), company, HOY), 400);
  await rechaza('costo gigante → 400', () => svc.create(base({ totalCost: '999999999999' }), company, HOY), 400);
  await rechaza('email de solo espacios → 400', () => svc.create(base({ email: '   ' }), company, HOY), 400);
  const cero = await svc.create(base({ totalCost: '0' }), company, HOY);
  t('costo 0 es válido (autopay/oferta) y entra al kardex a costo 0', cero.totalCost === '0.0000' && (await movs(cero.id))[0]?.uc === '0.0000');
  const nrec = await prisma.$queryRawUnsafe(`select count(*)::int n from streaming_accounts where platform_id=$1`, PLAT);
  t('las compras rechazadas no dejaron cuentas a medias', nrec[0].n === 8, `(${nrec[0].n})`);

  console.log('— Reciclaje de cuenta eliminada + historial');
  const email = 'zz-verif-reciclar@x.com';
  const r0 = await svc.create(base({ email, supplierId: SUP, profilesTotal: 5, periodMonths: 1, totalCost: '10' }), company, HOY, usuario.id);
  const antes = await fila(r0.id);
  await prisma.$executeRawUnsafe(`update account_profiles set status='BLOCKED' where account_id=$1 and profile_no=2`, r0.id);
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='DELETED', updated_at='2026-01-10 12:00' where id=$1`, r0.id);
  const kA = await kardex();
  const r1 = await svc.create(base({ email, supplierId: SUP2, profilesTotal: 3, periodMonths: 2, totalCost: '30', purchaseDate: iso(HOY), notes: 'segunda vida' }), company, HOY, usuario.id);
  const f1 = await fila(r1.id);
  const e2 = U.resolvePeriod(HOY, { periodMonths: 2 });
  t('conserva el mismo id (es la misma cuenta)', r1.id === r0.id);
  t('datos nuevos aplicados', f1.s === 'ACTIVE' && f1.sup === SUP2 && f1.cost === '30.0000' && f1.pt === 3 && f1.d === e2.durationDays && f1.c === iso(e2.cutoffDate) && f1.notes === 'segunda vida', JSON.stringify(f1));
  t('perfiles: quedan 3 (1..3), todos AVAILABLE (el bloqueado se libera)', JSON.stringify((await perfiles(r1.id)).map((p) => [p.n, p.s])) === JSON.stringify([[1, 'AVAILABLE'], [2, 'AVAILABLE'], [3, 'AVAILABLE']]) && r1.profiles.length === 3 && r1.profiles.every((p) => p.status === 'AVAILABLE'));
  const h = await svc.reactivations(r1.id, company);
  t('queda 1 registro de historial', h.length === 1);
  const h0 = h[0] ?? {};
  t('historial: lo de antes', h0.previous?.supplierId === SUP && h0.previous?.purchaseDate === antes.p && h0.previous?.cutoffDate === antes.c && h0.previous?.totalCost === '10.0000' && h0.previous?.profilesTotal === 5 && h0.previous?.durationDays === antes.d, JSON.stringify(h0.previous));
  t('historial: lo de ahora', h0.current?.supplierId === SUP2 && h0.current?.purchaseDate === iso(HOY) && h0.current?.cutoffDate === iso(e2.cutoffDate) && h0.current?.totalCost === '30.0000' && h0.current?.profilesTotal === 3 && h0.current?.durationDays === e2.durationDays, JSON.stringify(h0.current));
  t('historial: usuario, fecha de eliminación y días sin servicio', h0.reactivatedByUserId === usuario.id && new Date(h0.deletedAt).toISOString().startsWith('2026-01-10') && typeof h0.daysInactive === 'number', JSON.stringify(h0));
  t('kardex: nueva entrada por el ciclo nuevo', (await kardex()).stock - kA.stock === 3 * e2.durationDays);
  const mr = await movs(r1.id);
  t('kardex: 2 entradas de compra en total (ciclo 1 y ciclo 2)', mr.filter((x) => x.ref === 'ACCOUNT_PURCHASE').length === 2);

  // segundo reciclaje con MÁS perfiles que antes
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='DELETED' where id=$1`, r1.id);
  const r2 = await svc.create(base({ email, supplierId: SUP, profilesTotal: 8, periodMonths: undefined, durationDays: 45, totalCost: '9' }), company, HOY);
  t('segundo reciclaje con más perfiles: 1..8 sin chocar', r2.id === r0.id && JSON.stringify((await perfiles(r2.id)).map((p) => p.n)) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8]));
  t('historial acumula 2 registros, el más reciente primero', (await svc.reactivations(r2.id, company)).length === 2 && (await svc.reactivations(r2.id, company))[0].current.profilesTotal === 8);
  await rechaza('historial de cuenta inexistente → 404', () => svc.reactivations(999999999, company), 404);
  await rechaza('historial de otra empresa → 404', () => svc.reactivations(r2.id, otraEmp.sup ? company + 1000 : 0), 404);

  console.log('— Reciclaje bloqueado con ventas vigentes');
  const v0 = await svc.create(base({ email: 'zz-verif-conventa@x.com', profilesTotal: 2 }), company, HOY);
  const pr = (await perfiles(v0.id)); const [perf] = await prisma.$queryRawUnsafe(`select id from account_profiles where account_id=$1 order by profile_no limit 1`, v0.id);
  const venta = await prisma.streamingSale.create({ data: { companyId: company, platformId: PLAT, accountId: v0.id, profileId: perf.id, customerId: customer.id, accountEmailSnapshot: v0.email, profileNoSnapshot: 1, salePrice: '5', saleDate: HOY, daysAssigned: 30, cutoffDate: addDays(HOY, 30), costAtSale: '1', dailyCost: '0.03', status: 'ACTIVE' } });
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='DELETED' where id=$1`, v0.id);
  await rechaza('eliminada con venta ACTIVE → 400, no se recicla', () => svc.create(base({ email: 'zz-verif-conventa@x.com' }), company, HOY), 400, 'se les deben días');
  t('la cuenta sigue DELETED y sin historial', (await fila(v0.id)).s === 'DELETED' && (await svc.reactivations(v0.id, company)).length === 0);
  await prisma.streamingSale.update({ where: { id: venta.id }, data: { status: 'CLOSED' } });
  const v1 = await svc.create(base({ email: 'zz-verif-conventa@x.com', profilesTotal: 2 }), company, HOY);
  t('con la venta CERRADA sí se recicla y la venta vieja queda intacta', v1.id === v0.id && (await prisma.streamingSale.findUnique({ where: { id: venta.id } })).status === 'CLOSED');

  console.log('— Compras simultáneas');
  const em = 'zz-verif-carrera@x.com';
  const rs = await Promise.allSettled([svc.create(base({ email: em }), company, HOY), svc.create(base({ email: em }), company, HOY), svc.create(base({ email: em }), company, HOY)]);
  const oks = rs.filter((x) => x.status === 'fulfilled').length, bad = rs.filter((x) => x.status === 'rejected' && x.reason.status === 400).length;
  t('3 compras a la vez del mismo email: 1 gana, 2 dan 400 (no 500)', oks === 1 && bad === 2, JSON.stringify(rs.map((x) => x.status === 'rejected' ? x.reason.status ?? x.reason.message : 'ok')));
  const carrera = (await prisma.$queryRawUnsafe(`select id from streaming_accounts where platform_id=$1 and email=$2`, PLAT, em));
  t('y quedó una sola cuenta con sus perfiles', carrera.length === 1 && (await perfiles(carrera[0].id)).length === 5);
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='DELETED' where id=$1`, carrera[0].id);
  const rs2 = await Promise.allSettled([svc.create(base({ email: em }), company, HOY), svc.create(base({ email: em }), company, HOY)]);
  t('2 reciclajes a la vez: 1 gana, 1 da 400', rs2.filter((x) => x.status === 'fulfilled').length === 1 && rs2.filter((x) => x.status === 'rejected' && x.reason.status === 400).length === 1, JSON.stringify(rs2.map((x) => x.status === 'rejected' ? x.reason.status ?? x.reason.message : 'ok')));
  t('y el historial tiene un solo registro', (await svc.reactivations(carrera[0].id, company)).length === 1);

  console.log('— Kardex consistente al final');
  const kf = await kardex();
  const [sumIn] = await prisma.$queryRawUnsafe(`select coalesce(sum(case when type='IN' then qty when type='OUT' then -qty end),0)::int s from kardex_movements where item_id=(select id from cost_items where platform_id=$1)`, PLAT);
  t('stock = suma de los movimientos', kf.stock === sumIn.s, `(${kf.stock} vs ${sumIn.s})`);
  global.__cleanup = { customer: customer.id };
})().catch((e) => { fail++; console.log('ERROR INESPERADO', e); }).finally(async () => {
  try {
    if (PLAT) {
      await prisma.$executeRawUnsafe(`delete from streaming_sales where platform_id=$1`, PLAT);
      await prisma.$executeRawUnsafe(`delete from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from cost_items where platform_id=$1`, PLAT);
      await prisma.$executeRawUnsafe(`delete from account_reactivation_history where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from account_profiles where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from streaming_accounts where platform_id=$1`, PLAT);
      await prisma.streamingPlatform.delete({ where: { id: PLAT } });
    }
    await prisma.customer.deleteMany({ where: { name: 'ZZ-VERIF cliente' } });
  } catch (e) { console.log('Limpieza con problemas:', e.message); }
  const restos = await prisma.streamingPlatform.count({ where: { name: 'ZZ-VERIF-CUENTAS' } });
  console.log(`\n${ok} correctas, ${fail} con fallo | restos de prueba: ${restos}`);
  await prisma.$disconnect(); process.exit(fail ? 1 : 0);
});
