#!/usr/bin/env node
/**
 * Verifica RENOVAR cuenta (`StreamingAccountRenewalService`): suma de días, corte, estado, perfiles/ventas,
 * trazabilidad (`purchases`), kardex, validaciones, concurrencia, reciclaje y compras del proveedor.
 * Base de DESARROLLO; plataforma y proveedor aislados ("ZZ-VERIF-RENOVAR") que se borran al final.
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/verificar-cuentas-renovar.js [companyId=2]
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
const { StreamingAccountUpdateService } = require('../dist/src/streaming-account/streaming-account-update.service');
const { StreamingAccountRenewalService } = require('../dist/src/streaming-account/streaming-account-renewal.service');
const { SuppliersService } = require('../dist/src/suppliers/suppliers.service');
const { RenewAccountDto } = require('../dist/src/streaming-account/dto/renew-account.dto');
const { CorrectRenewalDto } = require('../dist/src/streaming-account/dto/correct-renewal.dto');
const U = require('../dist/src/streaming-account/account-period.util');

const company = Number(process.argv[2] ?? 2);
const prisma = new PrismaClient();
const kardexSvc = new KardexService(prisma);
const svc = new StreamingAccountsService(prisma, kardexSvc);
const upd = new StreamingAccountUpdateService(prisma, kardexSvc, svc);
const ren = new StreamingAccountRenewalService(prisma, kardexSvc, svc);
const sups = new SuppliersService(prisma, null, null);
let ok = 0, fail = 0;
const t = (n, c, x = '') => { if (c) ok++; else { fail++; console.log('  ✗', n, x); } };
const rechaza = async (n, fn, st, txt) => { try { await fn(); t(n, false, '(no lanzó)'); } catch (e) { t(n, e.status === st && (!txt || String(e.message).includes(txt)), `(status ${e.status}: ${e.message})`); } };
const D = (s) => new Date(s + 'T00:00:00Z');
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const HOY = D(iso(new Date()));
let seq = 0, PLAT, SUP, SUP_B;
const base = (o = {}) => ({ platformId: PLAT, supplierId: SUP, email: `zz-ren-${Date.now()}-${seq++}@x.com`, password: 'clave', profilesTotal: 5, purchaseDate: iso(HOY), periodMonths: 1, totalCost: '12', ...o });
const nueva = (o = {}) => svc.create(base(o.durationDays ? { periodMonths: undefined, ...o } : o), company, HOY);
const renew = (id, dto, hoy = HOY) => ren.renew(id, dto, company, hoy, undefined);
const dtoCheckC = async (body) => validate(plainToInstance(CorrectRenewalDto, body), { whitelist: true, forbidNonWhitelisted: true });
const dtoCheck = async (body) => validate(plainToInstance(RenewAccountDto, body), { whitelist: true, forbidNonWhitelisted: true });
const stock = async () => { const [i] = await prisma.$queryRawUnsafe(`select stock from cost_items where platform_id=$1`, PLAT); return i ? i.stock : 0; };
const sumMov = async () => (await prisma.$queryRawUnsafe(`select coalesce(sum(case when type='IN' then qty when type in ('OUT','ADJUST') then -qty end),0)::int s from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT))[0].s;
const fila = async (id) => (await prisma.$queryRawUnsafe(`select to_char(purchase_date,'YYYY-MM-DD') p, to_char(cutoff_date,'YYYY-MM-DD') c, duration_days d, total_cost::text cost, status::text s, supplier_id sup from streaming_accounts where id=$1`, id))[0];
const rens = (id) => prisma.$queryRawUnsafe(`select id, to_char(purchase_date,'YYYY-MM-DD') pd, to_char(period_start,'YYYY-MM-DD') ps, to_char(period_end,'YYYY-MM-DD') pe, duration_days d, total_cost::text cost, to_char(previous_cutoff_date,'YYYY-MM-DD') pc, previous_status::text pst, supplier_id sup, archived_at is not null arch from account_renewals where account_id=$1 order by id`, id);
const perfiles = (id) => prisma.$queryRawUnsafe(`select status::text s from account_profiles where account_id=$1 order by profile_no`, id).then((r) => r.map((x) => x.s));
const venta = async (id) => (await prisma.$queryRawUnsafe(`select status::text s, to_char(cutoff_date,'YYYY-MM-DD') c, paused_days_left pd, credit_amount::text cr, renewal_status::text rs from streaming_sales where id=$1`, id))[0];
const mes = (d, n) => iso(U.addMonthsUTC(D(d), n));

(async () => {
  console.log('— DTO');
  t('válido: meses + costo', (await dtoCheck({ periodMonths: 1, totalCost: '12' })).length === 0);
  t('válido: días + costo + fecha', (await dtoCheck({ durationDays: 30, totalCost: '0', purchaseDate: '2026-01-01' })).length === 0);
  t('sin costo → rechazado', (await dtoCheck({ periodMonths: 1 })).length > 0);
  for (const c of ['cutoffDate', 'supplierId', 'status', 'profilesTotal']) t(`rechaza ${c}`, (await dtoCheck({ periodMonths: 1, totalCost: '1', [c]: c === 'cutoffDate' ? '2030-01-01' : c === 'status' ? 'ACTIVE' : 3 })).length > 0);
  t('periodMonths 0 → rechazado', (await dtoCheck({ periodMonths: 0, totalCost: '1' })).length > 0);

  PLAT = (await prisma.streamingPlatform.create({ data: { companyId: company, name: 'ZZ-VERIF-RENOVAR' } })).id;
  SUP = (await prisma.supplier.create({ data: { companyId: company, name: 'ZZ-VERIF-RENOVAR prov A', contact: 'zz-a-' + Date.now() } })).id;
  SUP_B = (await prisma.supplier.create({ data: { companyId: company, name: 'ZZ-VERIF-RENOVAR prov B', contact: 'zz-b-' + Date.now() } })).id;
  const customer = await prisma.customer.create({ data: { companyId: company, name: 'ZZ-VERIF cliente ren', contact: 'zz-ren-' + Date.now() } });
  const [otraEmp] = await prisma.$queryRawUnsafe(`select id from companies where id<>$1 limit 1`, company);

  console.log('— Renovar una cuenta vigente: los días se SUMAN');
  const a = await nueva({ email: 'zz-ren-base@x.com' });
  const f0 = await fila(a.id);
  const k0 = await stock();
  const r1 = await renew(a.id, { periodMonths: 1, totalCost: '15' });
  const f1 = await fila(a.id);
  t('corte = corte anterior + 1 mes de calendario', f1.c === mes(f0.c, 1), `(${f0.c} → ${f1.c})`);
  t('la compra inicial NO se toca (fecha, días, costo, proveedor)', f1.p === f0.p && f1.d === f0.d && f1.cost === f0.cost && f1.sup === f0.sup);
  t('sigue ACTIVE y devuelve la cuenta con su forma de lista', f1.s === 'ACTIVE' && r1.id === a.id && r1.platform.name === 'ZZ-VERIF-RENOVAR' && r1.profiles.length === 5 && r1.cutoffDate.toISOString().slice(0, 10) === f1.c);
  const [x1] = await rens(a.id);
  t('trazabilidad: una renovación con inicio = corte anterior, fin = corte nuevo', x1.ps === f0.c && x1.pe === f1.c && x1.pc === f0.c && x1.pst === 'ACTIVE', JSON.stringify(x1));
  t('días reales, costo de ESTA renovación, proveedor de la cuenta, fecha de compra = hoy', x1.d === U.resolvePeriod(D(f0.c), { periodMonths: 1 }).durationDays && x1.cost === '15.0000' && x1.sup === SUP && x1.pd === iso(HOY));
  t('kardex: entran perfiles × días del período', (await stock()) - k0 === 5 * x1.d, `(${(await stock()) - k0})`);
  await renew(a.id, { durationDays: 30, totalCost: '10' });
  t('días exactos: +30 sobre el corte', (await fila(a.id)).c === iso(addDays(D(f1.c), 30)));
  await renew(a.id, { periodMonths: 3, totalCost: '0' });
  const f3 = await fila(a.id);
  t('costo 0 permitido, y 3 meses desde el corte', f3.c === mes(iso(addDays(D(f1.c), 30)), 3) && (await rens(a.id))[2].cost === '0.0000');
  t('tras 3 renovaciones la compra inicial sigue igual', f3.p === f0.p && f3.d === f0.d && f3.cost === f0.cost);

  console.log('— Fin de mes: 31-ene + 1 mes = 28-feb');
  const m = await nueva({ email: 'zz-ren-feb@x.com', purchaseDate: '2026-01-31', periodMonths: 1 });
  const fm = await fila(m.id);
  t('base: corte 28-feb', fm.c === '2026-02-28');
  await renew(m.id, { periodMonths: 1, totalCost: '5', purchaseDate: '2026-02-20' }, D('2026-02-20'));
  t('+1 mes desde 28-feb = 28-mar (calendario, no 31 días)', (await fila(m.id)).c === '2026-03-28', (await fila(m.id)).c);

  console.log('— Trazabilidad (`purchases`)');
  const p = await ren.purchases(a.id, company);
  t('4 compras: la inicial y 3 renovaciones, la más reciente primero', p.length === 4 && p[3].kind === 'INITIAL' && p.slice(0, 3).every((x) => x.kind === 'RENEWAL'));
  t('períodos consecutivos sin huecos ni solapes', p.every((x, i) => i === p.length - 1 || iso(x.periodStart) === iso(p[i + 1].periodEnd)), JSON.stringify(p.map((x) => [iso(x.periodStart), iso(x.periodEnd)])));
  t('el último período termina en el corte de la cuenta', iso(p[0].periodEnd) === (await fila(a.id)).c);
  t('la compra inicial muestra su costo y proveedor; las renovaciones el suyo', p[3].totalCost === '12.0000' && p[3].supplier.id === SUP && p[0].totalCost === '0.0000' && p[1].totalCost === '10.0000');
  t('suma de días = días entre la compra y el corte', p.reduce((s, x) => s + x.durationDays, 0) === Math.round((D((await fila(a.id)).c) - D(f0.p)) / 86400000));
  await rechaza('cuenta inexistente → 404', () => ren.purchases(99999999, company), 404);
  await rechaza('otra empresa → 404', () => ren.purchases(a.id, otraEmp.id), 404);

  console.log('— Validaciones');
  const c0 = (await fila(a.id)).c, k1 = await stock(), n0 = (await rens(a.id)).length;
  await rechaza('meses y días a la vez', () => renew(a.id, { periodMonths: 1, durationDays: 30, totalCost: '1' }), 400);
  await rechaza('sin período', () => renew(a.id, { totalCost: '1' }), 400);
  await rechaza('costo negativo', () => renew(a.id, { periodMonths: 1, totalCost: '-5' }), 400);
  await rechaza('costo inválido', () => renew(a.id, { periodMonths: 1, totalCost: 'abc' }), 400);
  await rechaza('costo gigante', () => renew(a.id, { periodMonths: 1, totalCost: '999999999' }), 400);
  await rechaza('fecha 2026-02-31', () => renew(a.id, { periodMonths: 1, totalCost: '1', purchaseDate: '2026-02-31' }), 400);
  await rechaza('período gigante', () => renew(a.id, { durationDays: 4000000, totalCost: '1' }), 400);
  await rechaza('cuenta inexistente → 404', () => renew(99999999, { periodMonths: 1, totalCost: '1' }), 404);
  await rechaza('otra empresa → 404', () => ren.renew(a.id, { periodMonths: 1, totalCost: '1' }, otraEmp.id, HOY), 404);
  t('los rechazos no dejaron nada (corte, renovaciones, kardex)', (await fila(a.id)).c === c0 && (await rens(a.id)).length === n0 && (await stock()) === k1);

  console.log('— Cuenta vencida: renueva desde la fecha de compra y se reanuda todo');
  const g = await nueva({ email: 'zz-ren-vencida@x.com', purchaseDate: iso(HOY), durationDays: 30, profilesTotal: 4 });
  const pf = await prisma.accountProfile.findFirst({ where: { accountId: g.id, profileNo: 1 } });
  await prisma.accountProfile.update({ where: { id: pf.id }, data: { status: 'SOLD' } });
  const v = await prisma.streamingSale.create({ data: { companyId: company, platformId: PLAT, accountId: g.id, profileId: pf.id, customerId: customer.id, accountEmailSnapshot: g.email, profileNoSnapshot: 1, salePrice: '30', saleDate: HOY, daysAssigned: 30, cutoffDate: addDays(HOY, 10), costAtSale: '1', dailyCost: '0.03', status: 'ACTIVE' } });
  await upd.update(g.id, { purchaseDate: iso(addDays(HOY, -60)), durationDays: 30 }, company, HOY);
  const fg = await fila(g.id);
  t('preparación: cuenta vencida, venta pausada, perfiles bloqueados', fg.s === 'EXPIRED' && (await venta(v.id)).s === 'PAUSED' && (await perfiles(g.id)).join() === 'SOLD,BLOCKED,BLOCKED,BLOCKED');
  await renew(g.id, { periodMonths: 1, totalCost: '20' });
  const fg2 = await fila(g.id);
  t('vuelve a ACTIVE con corte = hoy + 1 mes (no regala los días que pasaron)', fg2.s === 'ACTIVE' && fg2.c === mes(iso(HOY), 1), JSON.stringify(fg2));
  t('perfiles libres otra vez, el vendido sigue SOLD', (await perfiles(g.id)).join() === 'SOLD,AVAILABLE,AVAILABLE,AVAILABLE');
  const vg = await venta(v.id);
  t('la venta se reanuda con su corte intacto, sin pausa ni crédito', vg.s === 'ACTIVE' && vg.c === iso(addDays(HOY, 10)) && vg.pd === null && vg.cr === null && vg.rs === 'NOT_APPLICABLE', JSON.stringify(vg));
  const [xg] = await rens(g.id);
  t('trazabilidad: estado anterior EXPIRED, corte anterior y período desde hoy', xg.pst === 'EXPIRED' && xg.pc === fg.c && xg.ps === iso(HOY) && xg.pe === fg2.c, JSON.stringify(xg));

  console.log('— Vencida que sigue vencida tras renovar');
  const h = await nueva({ email: 'zz-ren-sigue@x.com', purchaseDate: iso(addDays(HOY, -90)), durationDays: 30 });
  t('preparación: nace vencida', (await fila(h.id)).s === 'EXPIRED');
  await renew(h.id, { durationDays: 10, totalCost: '3', purchaseDate: iso(addDays(HOY, -50)) });
  const fh = await fila(h.id);
  t('compra de hace 50 días + 10 días = corte aún pasado → sigue EXPIRED', fh.s === 'EXPIRED' && fh.c === iso(addDays(HOY, -40)), JSON.stringify(fh));

  console.log('— Fecha de compra distinta de hoy');
  const i = await nueva({ email: 'zz-ren-fechas@x.com', purchaseDate: iso(HOY), durationDays: 30 });
  const ci = (await fila(i.id)).c;
  await renew(i.id, { durationDays: 10, totalCost: '2', purchaseDate: iso(addDays(HOY, -5)) });
  t('comprada hace 5 días con cuenta vigente: el corte igual se suma (inicio = corte actual)', (await fila(i.id)).c === iso(addDays(D(ci), 10)));
  t('y se guarda la fecha real de compra', (await rens(i.id))[0].pd === iso(addDays(HOY, -5)));
  const ci2 = (await fila(i.id)).c;
  await renew(i.id, { durationDays: 10, totalCost: '2', purchaseDate: iso(addDays(D(ci2), 5)) });
  t('comprada para después del corte: arranca en esa fecha', (await rens(i.id))[1].ps === iso(addDays(D(ci2), 5)) && (await fila(i.id)).c === iso(addDays(D(ci2), 15)));

  console.log('— Inactiva y eliminada');
  const j = await nueva({ email: 'zz-ren-inact@x.com', durationDays: 30 });
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='INACTIVE' where id=$1`, j.id);
  await renew(j.id, { durationDays: 30, totalCost: '4' });
  t('INACTIVE se extiende pero sigue INACTIVE', (await fila(j.id)).s === 'INACTIVE' && (await fila(j.id)).c === iso(addDays(HOY, 60)));
  const k = await nueva({ email: 'zz-ren-borrada@x.com', durationDays: 30 });
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='DELETED' where id=$1`, k.id);
  await rechaza('cuenta eliminada → 400', () => renew(k.id, { durationDays: 30, totalCost: '1' }), 400, 'eliminada');

  console.log('— Editar datos de la cuenta después de renovarla');
  await upd.update(a.id, { notes: 'sí se puede', password: 'otra' }, company, HOY);
  t('editar datos (notas, clave) sí se puede', (await prisma.streamingAccount.findUnique({ where: { id: a.id } })).notes === 'sí se puede');
  t('el corte no cambió', (await fila(a.id)).c === c0);

  console.log('— Editar una cuenta con renovaciones = editar la compra VIGENTE');
  {
    const H = HOY, dia = (n) => iso(addDays(H, n));
    const cadena = async (id) => (await rens(id)).map((x) => [x.ps, x.pe, x.d, x.pc]);
    const mkChain = async (mail) => { const x = await nueva({ email: mail, purchaseDate: dia(0), durationDays: 30, profilesTotal: 4 }); await renew(x.id, { durationDays: 10, totalCost: '5' }); await renew(x.id, { durationDays: 20, totalCost: '6' }); return x; };

    // 1) Hoy cae en la compra INICIAL → se edita la inicial y las renovaciones se recorren
    const x = await mkChain('zz-ren-vig-ini@x.com');
    t('preparación: inicial 30 + 10 + 20 → corte hoy+60', (await fila(x.id)).c === dia(60));
    const k0 = await stock();
    const rx = await upd.update(x.id, { durationDays: 20 }, company, H);
    const fx = await fila(x.id);
    t('la inicial queda en 20 días y el corte = inicial + las renovaciones (hoy+50)', fx.d === 20 && fx.c === dia(50) && iso(rx.cutoffDate) === dia(50), JSON.stringify(fx));
    t('las renovaciones se recorren en cadena y encadenan con la inicial', JSON.stringify(await cadena(x.id)) === JSON.stringify([[dia(20), dia(30), 10, dia(20)], [dia(30), dia(50), 20, dia(30)]]), JSON.stringify(await cadena(x.id)));
    t('costos intactos (inicial y renovaciones)', fx.cost === '12.0000' && (await rens(x.id)).map((r) => r.cost).join() === '5.0000,6.0000');
    t('kardex: salen 10 días × 4 perfiles y cuadra con los movimientos', k0 - (await stock()) === 40 && (await stock()) === (await sumMov()), `(${k0} → ${await stock()})`);
    const pu = await ren.purchases(x.id, company, H);
    t('purchases marca la vigente (la inicial) y los períodos nuevos', pu.filter((p) => p.current).length === 1 && pu[2].kind === 'INITIAL' && pu[2].current && iso(pu[2].periodEnd) === dia(20) && iso(pu[0].periodEnd) === dia(50), JSON.stringify(pu.map((p) => [p.kind, p.current, iso(p.periodEnd)])));
    await upd.update(x.id, { purchaseDate: dia(-2) }, company, H);
    t('cambiar la fecha de compra de la inicial mueve todo (mismos días)', (await fila(x.id)).p === dia(-2) && (await fila(x.id)).c === dia(48) && JSON.stringify(await cadena(x.id)) === JSON.stringify([[dia(18), dia(28), 10, dia(18)], [dia(28), dia(48), 20, dia(28)]]));
    await upd.update(x.id, { periodMonths: 1 }, company, H);
    t('meses de calendario en la inicial', (await fila(x.id)).c === iso(addDays(U.addMonthsUTC(D(dia(-2)), 1), 30)) && (await stock()) === (await sumMov()));

    // 2) Hoy cae en una RENOVACIÓN → se edita esa; la inicial no se toca
    const y = await mkChain('zz-ren-vig-ren@x.com');
    const hoy35 = addDays(H, 35);
    const puy = await ren.purchases(y.id, company, hoy35);
    t('con hoy = día 35 la vigente es la renovación 1', puy.filter((p) => p.current).length === 1 && puy.find((p) => p.current).kind === 'RENEWAL' && iso(puy.find((p) => p.current).periodStart) === dia(30), JSON.stringify(puy.map((p) => [p.kind, p.current])));
    const fy0 = await fila(y.id);
    await upd.update(y.id, { durationDays: 25 }, company, hoy35);
    const fy = await fila(y.id);
    t('la inicial NO se toca (fecha, días, costo)', fy.p === fy0.p && fy.d === 30 && fy.cost === fy0.cost);
    t('la renovación 1 pasa a 25 días y la 2 se recorre; corte = día 75', JSON.stringify(await cadena(y.id)) === JSON.stringify([[dia(30), dia(55), 25, dia(30)], [dia(55), dia(75), 20, dia(55)]]) && fy.c === dia(75), JSON.stringify([await cadena(y.id), fy.c]));
    await upd.update(y.id, { purchaseDate: dia(33) }, company, hoy35);
    t('fecha de compra de la renovación posterior al corte anterior: empieza ahí', JSON.stringify((await cadena(y.id))[0]) === JSON.stringify([dia(33), dia(58), 25, dia(30)]) && (await fila(y.id)).c === dia(78), JSON.stringify(await cadena(y.id)));
    t('compras del proveedor no cambian al mover fechas', (await rens(y.id)).map((r) => r.cost).join() === '5.0000,6.0000' && (await stock()) === (await sumMov()));

    // 3) Todo vencido → la vigente es la última
    const z = await nueva({ email: 'zz-ren-vig-venc@x.com', purchaseDate: dia(0), durationDays: 30, profilesTotal: 4 });
    await renew(z.id, { durationDays: 10, totalCost: '5' });
    const hoy100 = addDays(H, 100);
    const pz = await ren.purchases(z.id, company, hoy100);
    t('con todo vencido la vigente es la última', pz[0].current && !pz[1].current);
    await upd.update(z.id, { durationDays: 50 }, company, hoy100);
    t('se edita la última (50 días) y la inicial queda', JSON.stringify(await cadena(z.id)) === JSON.stringify([[dia(30), dia(80), 50, dia(30)]]) && (await fila(z.id)).d === 30 && (await fila(z.id)).s === 'EXPIRED');

    // 4) Renovación con hueco (se compró después de que venció)
    const g2 = await nueva({ email: 'zz-ren-hueco@x.com', purchaseDate: dia(0), durationDays: 30, profilesTotal: 4 });
    await renew(g2.id, { durationDays: 10, totalCost: '5', purchaseDate: dia(100) });
    t('preparación: la renovación arranca en su fecha de compra (día 100)', (await cadena(g2.id))[0][0] === dia(100));
    await upd.update(g2.id, { durationDays: 40 }, company, H);
    t('al alargar la inicial, la renovación conserva su inicio (el hueco se achica)', JSON.stringify(await cadena(g2.id)) === JSON.stringify([[dia(100), dia(110), 10, dia(40)]]) && (await fila(g2.id)).c === dia(110));
    await upd.update(g2.id, { durationDays: 150 }, company, H);
    t('si la inicial pasa de la fecha de compra, la renovación empieza donde termina la inicial', JSON.stringify(await cadena(g2.id)) === JSON.stringify([[dia(150), dia(160), 10, dia(150)]]) && (await fila(g2.id)).c === dia(160));

    // 5) Validaciones y datos sueltos
    await rechaza('meses y días a la vez → 400', () => upd.update(x.id, { periodMonths: 1, durationDays: 5 }, company, H), 400);
    await rechaza('fecha imposible → 400', () => upd.update(x.id, { purchaseDate: '2026-02-31' }, company, H), 400);
    const cxx = (await fila(x.id)).c;
    await upd.update(x.id, { notes: 'sí se puede', password: 'otra' }, company, H);
    t('editar datos sueltos no mueve nada', (await fila(x.id)).c === cxx);
    t('los rechazos no cambiaron nada', (await fila(x.id)).c === cxx && (await stock()) === (await sumMov()));
  }

  console.log('— Concurrencia');
  const l = await nueva({ email: 'zz-ren-conc@x.com', durationDays: 30 });
  const cl = (await fila(l.id)).c, sl = await stock();
  await Promise.all([10, 10, 10].map((d) => renew(l.id, { durationDays: d, totalCost: '1' })));
  const rl = await rens(l.id);
  t('tres renovaciones a la vez: el corte suma las tres', (await fila(l.id)).c === iso(addDays(D(cl), 30)) && rl.length === 3);
  t('encadenadas: cada una empieza donde terminó la anterior', rl[0].ps === cl && rl[1].ps === rl[0].pe && rl[2].ps === rl[1].pe && rl[2].pe === (await fila(l.id)).c, JSON.stringify(rl.map((x) => [x.ps, x.pe])));
  t('kardex: +5 perfiles × 30 días', (await stock()) - sl === 150, `(${(await stock()) - sl})`);

  console.log('— Compras del proveedor (suman las renovaciones)');
  const s0 = await sups.findOne(SUP, company);
  const lista0 = await sups.accountsBySupplier(SUP, company);
  const acc = await nueva({ email: 'zz-ren-prov@x.com', durationDays: 30, totalCost: '100' });
  const sA = await sups.findOne(SUP, company);
  t('compra inicial suma 100', Number(sA.totalPurchased) - Number(s0.totalPurchased) === 100);
  await renew(acc.id, { durationDays: 30, totalCost: '40' });
  await renew(acc.id, { durationDays: 30, totalCost: '25.5', purchaseDate: iso(addDays(HOY, 3)) });
  const sB = await sups.findOne(SUP, company);
  t('cada renovación suma al proveedor (+65,5)', Math.abs(Number(sB.totalPurchased) - Number(sA.totalPurchased) - 65.5) < 0.001, `(${sA.totalPurchased} → ${sB.totalPurchased})`);
  const [mx] = await prisma.$queryRawUnsafe(`select to_char(greatest((select max(purchase_date) from streaming_accounts where supplier_id=$1), (select max(purchase_date) from account_renewals where supplier_id=$1)),'YYYY-MM-DD') d`, SUP);
  t('la última compra del proveedor = la más reciente entre cuentas y renovaciones', iso(sB.lastPurchaseAt) === mx.d, `(${iso(sB.lastPurchaseAt)} vs ${mx.d})`);
  t('las cuentas del proveedor no aumentan por renovar', sB.totalAccounts === sA.totalAccounts);
  const lista = await sups.accountsBySupplier(SUP, company);
  const fila_ = lista.find((x) => x.id === acc.id);
  t('en la lista de cuentas del proveedor esa cuenta muestra 100 + 65,5 y 2 renovaciones', Math.abs(Number(fila_.totalCost) - 165.5) < 0.001 && fila_.renewals === 2, JSON.stringify(fila_));
  t('la suma de la lista = total comprado del proveedor', Math.abs(lista.reduce((s, x) => s + Number(x.totalCost), 0) - Number(sB.totalPurchased)) < 0.001, `(${lista.reduce((s, x) => s + Number(x.totalCost), 0)} vs ${sB.totalPurchased})`);

  console.log('— Cambiar el proveedor de la cuenta después: cada compra queda con quien se la compró');
  const b0 = await sups.findOne(SUP_B, company);
  await upd.update(acc.id, { supplierId: SUP_B }, company, HOY);
  const sA2 = await sups.findOne(SUP, company), sB2 = await sups.findOne(SUP_B, company);
  t('el proveedor anterior conserva las renovaciones que le compró (65,5)', Math.abs(Number(sA2.totalPurchased) - Number(sB.totalPurchased) + 100) < 0.001, `(${sB.totalPurchased} → ${sA2.totalPurchased})`);
  t('el nuevo proveedor pasa a tener la compra inicial (100) y no las renovaciones', Math.abs(Number(sB2.totalPurchased) - Number(b0.totalPurchased) - 100) < 0.001);
  const listaA = await sups.accountsBySupplier(SUP, company), listaB = await sups.accountsBySupplier(SUP_B, company);
  t('listas coherentes con los totales de ambos', Math.abs(listaA.reduce((s, x) => s + Number(x.totalCost), 0) - Number(sA2.totalPurchased)) < 0.001 && Math.abs(listaB.reduce((s, x) => s + Number(x.totalCost), 0) - Number(sB2.totalPurchased)) < 0.001);
  await renew(acc.id, { durationDays: 5, totalCost: '7' });
  t('una renovación nueva va al proveedor actual de la cuenta', (await rens(acc.id)).at(-1).sup === SUP_B);

  console.log('— Cuenta eliminada y vuelta a comprar (reciclaje)');
  const sBefore = await sups.findOne(SUP, company);
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='DELETED' where id=$1`, acc.id);
  const acc2 = await svc.create(base({ email: (await prisma.streamingAccount.findUnique({ where: { id: acc.id } })).email, supplierId: SUP, durationDays: 30, periodMonths: undefined, totalCost: '50' }), company, HOY);
  t('se recicla la misma cuenta', acc2.id === acc.id);
  const pr = await ren.purchases(acc.id, company);
  t('la cuenta nueva solo muestra su compra actual (las renovaciones viejas se archivan)', pr.length === 1 && pr[0].kind === 'INITIAL' && pr[0].totalCost === '50.0000', JSON.stringify(pr));
  t('las renovaciones viejas siguen contando en el proveedor al que se le compró', (await rens(acc.id)).every((x) => x.arch) && Math.abs(Number((await sups.findOne(SUP, company)).totalPurchased) - Number(sBefore.totalPurchased) - 50) < 0.001);
  await renew(acc.id, { durationDays: 30, totalCost: '9' });
  t('y se puede renovar de nuevo, con trazabilidad limpia', (await ren.purchases(acc.id, company)).length === 2);

  {
  console.log('— Corregir la última renovación (días mal puestos)');
  const cr = (id, rid, dto, hoy = HOY) => ren.correct(id, rid, dto, company, hoy);
  const totalProv = async () => Number((await sups.findOne(SUP, company)).totalPurchased);
  const mc = await nueva({ email: 'zz-ren-corregir@x.com', purchaseDate: iso(HOY), durationDays: 30, profilesTotal: 4 });
  const cm0 = (await fila(mc.id)).c;
  await renew(mc.id, { durationDays: 10, totalCost: '5' });
  const [rm] = await rens(mc.id);
  t('preparación: renovó 10 días por error', (await fila(mc.id)).c === iso(addDays(D(cm0), 10)));
  let pu = await ren.purchases(mc.id, company);
  t('purchases marca solo la última renovación como editable', pu.filter((p) => p.editable).length === 1 && pu[0].editable && pu[0].id === rm.id && pu[0].kind === 'RENEWAL' && pu[1].kind === 'INITIAL' && !pu[1].editable && iso(pu[0].previousCutoff) === cm0);
  const tp0 = await totalProv(), kk0 = await stock();
  const rr = await cr(mc.id, rm.id, { durationDays: 30 });
  const fm = await fila(mc.id), [rm2] = await rens(mc.id);
  t('corte = corte anterior + 30 días y devuelve la cuenta', fm.c === iso(addDays(D(cm0), 30)) && iso(rr.cutoffDate) === fm.c, JSON.stringify(fm));
  t('la renovación quedó con 30 días, mismo costo, mismo corte anterior; la compra inicial intacta', rm2.d === 30 && rm2.cost === '5.0000' && rm2.ps === cm0 && rm2.pe === fm.c && rm2.pc === cm0 && fm.d === 30 && fm.cost === '12.0000', JSON.stringify([rm2, fm]));
  t('y ahora SÍ se puede seguir con el resto: corte correcto en la lista', (await svc.findOne(mc.id, company)).cutoffDate.toISOString().slice(0, 10) === fm.c);
  t('kardex: entraron los 20 días x 4 perfiles que faltaban (stock = suma de movimientos)', (await stock()) === kk0 + 80 && (await stock()) === (await sumMov()), `(${kk0} → ${await stock()})`);
  t('compras del proveedor no cambian (mismo costo)', Math.abs((await totalProv()) - tp0) < 0.001);

  console.log('— Corregir costo, fecha de compra y meses');
  await cr(mc.id, rm.id, { totalCost: '8.5' });
  const [rm3] = await rens(mc.id);
  t('solo costo: corte igual, costo nuevo, proveedor suma la diferencia', rm3.cost === '8.5000' && (await fila(mc.id)).c === fm.c && Math.abs((await totalProv()) - tp0 - 3.5) < 0.001);
  const kk1 = await stock();
  await cr(mc.id, rm.id, { periodMonths: 1 });
  const fm2 = await fila(mc.id);
  t('meses de calendario desde el corte anterior', fm2.c === mes(cm0, 1) && (await rens(mc.id))[0].d === U.resolvePeriod(D(cm0), { periodMonths: 1 }).durationDays, JSON.stringify(fm2));
  t('kardex sigue = suma de movimientos', (await stock()) === (await sumMov()) && (await stock()) - kk1 === ((await rens(mc.id))[0].d - 30) * 4);
  const kk2 = await stock(), mv2 = await prisma.$queryRawUnsafe(`select count(*)::int n from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT);
  await cr(mc.id, rm.id, { durationDays: (await rens(mc.id))[0].d, totalCost: '8.5' });
  const mv3 = await prisma.$queryRawUnsafe(`select count(*)::int n from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT);
  t('corregir con los mismos datos no hace nada (ni kardex)', (await stock()) === kk2 && mv3[0].n === mv2[0].n);
  await cr(mc.id, rm.id, { purchaseDate: iso(addDays(HOY, -5)), durationDays: 20 });
  t('fecha de compra anterior: el período sigue arrancando en el corte anterior', (await rens(mc.id))[0].ps === cm0 && (await fila(mc.id)).c === iso(addDays(D(cm0), 20)) && (await rens(mc.id))[0].pd === iso(addDays(HOY, -5)));

  console.log('— Validaciones de corregir');
  const cA = (await fila(mc.id)).c, nA = await stock();
  await rechaza('meses y días a la vez', () => cr(mc.id, rm.id, { periodMonths: 1, durationDays: 5 }), 400);
  await rechaza('vacío', () => cr(mc.id, rm.id, {}), 400, 'nada');
  await rechaza('costo negativo', () => cr(mc.id, rm.id, { totalCost: '-1' }), 400);
  await rechaza('fecha imposible', () => cr(mc.id, rm.id, { purchaseDate: '2026-02-31' }), 400);
  await rechaza('renovación inexistente → 404', () => cr(mc.id, 99999999, { durationDays: 5 }), 404);
  await rechaza('renovación de otra cuenta → 404', () => cr(a.id, rm.id, { durationDays: 5 }), 404);
  await rechaza('otra empresa → 404', () => ren.correct(mc.id, rm.id, { durationDays: 5 }, otraEmp.id, HOY), 404);
  t('los rechazos no cambiaron nada', (await fila(mc.id)).c === cA && (await stock()) === nA);
  const dd = await dtoCheckC({ durationDays: 5 });
  t('DTO: acepta días; rechaza campos ajenos (cutoffDate, status)', dd.length === 0 && (await dtoCheckC({ cutoffDate: '2030-01-01' })).length > 0 && (await dtoCheckC({ status: 'ACTIVE' })).length > 0);

  console.log('— Solo la última se corrige o se deshace');
  const n1 = await nueva({ email: 'zz-ren-orden@x.com', purchaseDate: iso(HOY), durationDays: 30 });
  await renew(n1.id, { durationDays: 10, totalCost: '2' });
  await renew(n1.id, { durationDays: 20, totalCost: '3' });
  const [q1, q2] = await rens(n1.id);
  await rechaza('corregir la primera con otra posterior → 400', () => cr(n1.id, q1.id, { durationDays: 5 }), 400, 'última');
  await rechaza('deshacer la primera con otra posterior → 400', () => ren.undo(n1.id, q1.id, company, HOY), 400, 'última');

  console.log('— Deshacer la última renovación');
  const kk3 = await stock(), tp1 = await totalProv();
  const fu0 = await fila(n1.id);
  const ru = await ren.undo(n1.id, q2.id, company, HOY);
  const fu1 = await fila(n1.id);
  t('la cuenta vuelve al corte de la renovación anterior y devuelve la cuenta', fu1.c === q1.pe && iso(ru.cutoffDate) === fu1.c && fu1.s === 'ACTIVE', JSON.stringify([fu0, fu1]));
  t('la renovación se borra (queda 1) y deja de sumar al proveedor', (await rens(n1.id)).length === 1 && Math.abs(tp1 - (await totalProv()) - 3) < 0.001);
  t('kardex: salen los perfil-días de esa renovación y cuadra con los movimientos', kk3 - (await stock()) === 20 * 5 && (await stock()) === (await sumMov()), `(${kk3} → ${await stock()})`);
  await ren.undo(n1.id, q1.id, company, HOY);
  const fu2 = await fila(n1.id);
  t('deshacer la otra: corte original, sin renovaciones, trazabilidad solo con la compra inicial', fu2.c === iso(addDays(D(fu0.p), 30)) && (await rens(n1.id)).length === 0 && (await ren.purchases(n1.id, company)).length === 1);
  await rechaza('deshacer otra vez → 404', () => ren.undo(n1.id, q1.id, company, HOY), 404);
  await upd.update(n1.id, { durationDays: 45 }, company, HOY);
  t('sin renovaciones, la cuenta vuelve a poder editarse (fechas)', (await fila(n1.id)).c === iso(addDays(D(fu0.p), 45)));
  t('kardex = suma de movimientos', (await stock()) === (await sumMov()));

  console.log('— Cuenta vencida que se reactivó con la renovación: al deshacer vuelve a vencida');
  const w = await nueva({ email: 'zz-ren-undo-venc@x.com', purchaseDate: iso(HOY), durationDays: 30, profilesTotal: 4 });
  const pw = await prisma.accountProfile.findFirst({ where: { accountId: w.id, profileNo: 1 } });
  await prisma.accountProfile.update({ where: { id: pw.id }, data: { status: 'SOLD' } });
  const vw = await prisma.streamingSale.create({ data: { companyId: company, platformId: PLAT, accountId: w.id, profileId: pw.id, customerId: customer.id, accountEmailSnapshot: w.email, profileNoSnapshot: 1, salePrice: '30', saleDate: HOY, daysAssigned: 30, cutoffDate: addDays(HOY, 10), costAtSale: '1', dailyCost: '0.03', status: 'ACTIVE' } });
  await upd.update(w.id, { purchaseDate: iso(addDays(HOY, -60)), durationDays: 30 }, company, HOY);
  await renew(w.id, { periodMonths: 1, totalCost: '20' });
  t('preparación: reactivada por la renovación', (await fila(w.id)).s === 'ACTIVE' && (await venta(vw.id)).s === 'ACTIVE');
  const [rw] = await rens(w.id);
  await ren.undo(w.id, rw.id, company, HOY);
  t('vuelve a EXPIRED, venta pausada y perfiles bloqueados', (await fila(w.id)).s === 'EXPIRED' && (await venta(vw.id)).s === 'PAUSED' && (await perfiles(w.id)).join() === 'SOLD,BLOCKED,BLOCKED,BLOCKED', JSON.stringify([await fila(w.id), await venta(vw.id), await perfiles(w.id)]));
  await renew(w.id, { periodMonths: 1, totalCost: '20' });
  const [rw2] = await rens(w.id);
  await cr(w.id, rw2.id, { durationDays: 3, purchaseDate: iso(addDays(HOY, -50)) });
  t('corregir una renovación a algo que sigue vencido pausa de nuevo', (await fila(w.id)).s === 'EXPIRED' && (await venta(vw.id)).s === 'PAUSED', JSON.stringify(await fila(w.id)));

  console.log('— Rapidez');
  const tt0 = Date.now();
  await cr(n1.id, 99999999, { durationDays: 3 }).catch(() => {});
  const x = await nueva({ email: 'zz-ren-rap@x.com' });
  await renew(x.id, { periodMonths: 1, totalCost: '1' });
  const [rx] = await rens(x.id);
  const t1 = Date.now();
  await cr(x.id, rx.id, { durationDays: 20 });
  const t2 = Date.now();
  await ren.undo(x.id, rx.id, company, HOY);
  const t3 = Date.now();
  console.log(`  (corregir ${t2 - t1} ms, deshacer ${t3 - t2} ms)`);
  t('corregir y deshacer < 3 s', t2 - t1 < 3000 && t3 - t2 < 3000);

  }

  console.log('— Kardex consistente al final');
  t('stock = suma de movimientos', (await stock()) === (await sumMov()), `(${await stock()} vs ${await sumMov()})`);
})().catch((e) => { fail++; console.log('ERROR INESPERADO', e); }).finally(async () => {
  try {
    if (PLAT) {
      await prisma.$executeRawUnsafe(`delete from streaming_sales where platform_id=$1`, PLAT);
      await prisma.$executeRawUnsafe(`delete from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from cost_items where platform_id=$1`, PLAT);
      await prisma.$executeRawUnsafe(`delete from account_renewals where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from account_reactivation_history where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from account_profiles where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from streaming_accounts where platform_id=$1`, PLAT);
      await prisma.streamingPlatform.delete({ where: { id: PLAT } });
    }
    await prisma.supplier.deleteMany({ where: { name: { startsWith: 'ZZ-VERIF-RENOVAR' } } });
    await prisma.customer.deleteMany({ where: { name: 'ZZ-VERIF cliente ren' } });
  } catch (e) { console.log('Limpieza con problemas:', e.message); }
  const restos = (await prisma.streamingPlatform.count({ where: { name: 'ZZ-VERIF-RENOVAR' } })) + (await prisma.supplier.count({ where: { name: { startsWith: 'ZZ-VERIF-RENOVAR' } } }));
  console.log(`\n${ok} correctas, ${fail} con fallo | restos de prueba: ${restos}`);
  await prisma.$disconnect(); process.exit(fail ? 1 : 0);
});
