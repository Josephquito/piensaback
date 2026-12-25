#!/usr/bin/env node
/**
 * Verifica EDITAR cuenta (`StreamingAccountUpdateService.update`): datos, recálculo de fechas, estado,
 * perfiles/ventas, kardex, validaciones, eliminadas y concurrencia. Base de DESARROLLO, plataforma aislada
 * "ZZ-VERIF-UPDATE" (y "ZZ-VERIF-UPDATE-2") que se borran al final.
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/verificar-cuentas-update.js [companyId=2]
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
const { UpdateStreamingAccountDto } = require('../dist/src/streaming-account/dto/update-streaming-account.dto');
const U = require('../dist/src/streaming-account/account-period.util');

const company = Number(process.argv[2] ?? 2);
const prisma = new PrismaClient();
const kardexSvc = new KardexService(prisma);
const svc = new StreamingAccountsService(prisma, kardexSvc);
const upd = new StreamingAccountUpdateService(prisma, kardexSvc, svc);
let ok = 0, fail = 0;
const t = (n, c, x = '') => { if (c) ok++; else { fail++; console.log('  ✗', n, x); } };
const rechaza = async (n, fn, st, txt) => { try { await fn(); t(n, false, '(no lanzó)'); } catch (e) { t(n, e.status === st && (!txt || String(e.message).includes(txt)), `(status ${e.status}: ${e.message})`); } };
const D = (s) => new Date(s + 'T00:00:00Z');
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const HOY = D(iso(new Date()));
let seq = 0, PLAT, PLAT2, SUP, SUP2;
const base = (o = {}) => ({ platformId: PLAT, supplierId: SUP, email: `zz-upd-${Date.now()}-${seq++}@x.com`, password: 'clave', profilesTotal: 5, purchaseDate: iso(HOY), periodMonths: 1, totalCost: '12', ...o });
const dtoCheck = async (body) => validate(plainToInstance(UpdateStreamingAccountDto, body), { whitelist: true, forbidNonWhitelisted: true });
const stock = async (plat) => { const [i] = await prisma.$queryRawUnsafe(`select stock from cost_items where platform_id=$1`, plat); return i ? i.stock : 0; };
// aquí todo ADJUST es una salida (registerAdjustOut guarda las salidas de ajuste con tipo ADJUST)
const sumMov = async (plat) => (await prisma.$queryRawUnsafe(`select coalesce(sum(case when type='IN' then qty when type in ('OUT','ADJUST') then -qty end),0)::int s from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, plat))[0].s;
const fila = async (id) => (await prisma.$queryRawUnsafe(`select email, password, to_char(purchase_date,'YYYY-MM-DD') p, to_char(cutoff_date,'YYYY-MM-DD') c, duration_days d, total_cost::text cost, status::text s, supplier_id sup, platform_id plat, notes, profiles_total pt from streaming_accounts where id=$1`, id))[0];
const perfiles = (id) => prisma.$queryRawUnsafe(`select profile_no n, status::text s from account_profiles where account_id=$1 order by profile_no`, id);
const venta = async (id) => (await prisma.$queryRawUnsafe(`select status::text s, to_char(cutoff_date,'YYYY-MM-DD') c, paused_days_left pd, credit_amount::text cr, renewal_status::text rs, paused_at is not null pa from streaming_sales where id=$1`, id))[0];
const tope = (n) => Math.max(0, Math.ceil((n.getTime() - HOY.getTime()) / 86400000));
const nueva = async (o = {}) => svc.create(base(o.durationDays ? { periodMonths: undefined, ...o } : o), company, HOY);
const up = (id, dto) => upd.update(id, dto, company, HOY);

(async () => {
  console.log('— DTO');
  t('DTO válido: solo notas', (await dtoCheck({ notes: 'x' })).length === 0);
  t('DTO válido: usuario corto sin @', (await dtoCheck({ email: 'u1' })).length === 0);
  t('DTO válido: meses + fecha', (await dtoCheck({ purchaseDate: '2026-01-31', periodMonths: 1 })).length === 0);
  t('DTO válido: notes null', (await dtoCheck({ notes: null })).length === 0);
  for (const campo of ['cutoffDate', 'totalCost', 'profilesTotal', 'status'])
    t(`DTO rechaza ${campo}`, (await dtoCheck({ [campo]: campo === 'totalCost' ? '5' : campo === 'profilesTotal' ? 3 : campo === 'status' ? 'ACTIVE' : '2026-01-01' })).length > 0);
  t('DTO: periodMonths 0 rechazado', (await dtoCheck({ periodMonths: 0 })).length > 0);
  t('DTO: durationDays 0 rechazado', (await dtoCheck({ durationDays: 0 })).length > 0);
  t('DTO: email vacío rechazado', (await dtoCheck({ email: '' })).length > 0);

  // ── preparación aislada ──
  PLAT = (await prisma.streamingPlatform.create({ data: { companyId: company, name: 'ZZ-VERIF-UPDATE' } })).id;
  PLAT2 = (await prisma.streamingPlatform.create({ data: { companyId: company, name: 'ZZ-VERIF-UPDATE-2' } })).id;
  const sups = await prisma.$queryRawUnsafe(`select id from suppliers where company_id=$1 order by id limit 2`, company);
  SUP = sups[0].id; SUP2 = sups[1].id;
  const [otraEmp] = await prisma.$queryRawUnsafe(`select s.id sup, p.id plat from suppliers s, streaming_platforms p where s.company_id<>$1 and p.company_id<>$1 limit 1`, company);
  const customer = await prisma.customer.create({ data: { companyId: company, name: 'ZZ-VERIF cliente upd', contact: 'zz-upd-' + Date.now() } });

  console.log('— Datos sueltos (camino rápido)');
  const a = await nueva({ email: 'zz-upd-base@x.com', notes: 'nota original' });
  const f0 = await fila(a.id);
  const r1 = await up(a.id, { notes: 'otra nota' });
  const f1 = await fila(a.id);
  t('solo notas: el resto igual', f1.notes === 'otra nota' && f1.email === f0.email && f1.password === f0.password && f1.c === f0.c && f1.p === f0.p && f1.d === f0.d && f1.sup === f0.sup && f1.cost === f0.cost && f1.s === 'ACTIVE');
  t('devuelve la cuenta con forma de lista (plataforma, proveedor, perfiles)', r1.id === a.id && r1.platform.name === 'ZZ-VERIF-UPDATE' && typeof r1.supplier.name === 'string' && r1.profiles.length === 5 && r1.notes === 'otra nota' && typeof r1.password === 'string');
  await up(a.id, { notes: '   ' }); t('notas vacías → se borran', (await fila(a.id)).notes === null);
  await up(a.id, { notes: 'x' }); await up(a.id, { notes: null }); t('notas null → se borran', (await fila(a.id)).notes === null);
  await up(a.id, { notes: 'queda' }); await up(a.id, { password: 'nueva' });
  t('sin enviar notas, se conservan', (await fila(a.id)).notes === 'queda' && (await fila(a.id)).password === 'nueva');
  await up(a.id, { email: '  usuario1  ', supplierId: SUP2 });
  const f2 = await fila(a.id);
  t('email recortado, usuario sin @ permitido, proveedor cambiado', f2.email === 'usuario1' && f2.sup === SUP2);
  t('el costo y las fechas no se tocan al editar datos', f2.cost === f0.cost && f2.c === f0.c && f2.d === f0.d);
  await rechaza('email vacío', () => up(a.id, { email: '   ' }), 400);
  await rechaza('proveedor de otra empresa → 404', () => up(a.id, { supplierId: otraEmp.sup }), 404, 'Proveedor');
  await rechaza('cuenta inexistente → 404', () => up(99999999, { notes: 'x' }), 404, 'Cuenta');
  await rechaza('cuenta de otra empresa → 404', () => upd.update(a.id, { notes: 'x' }, company + 9999, HOY), 404);

  console.log('— Correo repetido');
  const b = await nueva({ email: 'zz-upd-b@x.com' });
  await rechaza('email igual al de otra cuenta de la plataforma → 400', () => up(b.id, { email: 'usuario1' }), 400, 'Ya existe');
  await rechaza('(también cambiando fechas)', () => up(b.id, { email: 'usuario1', durationDays: 40 }), 400, 'Ya existe');
  t('la cuenta no quedó a medias', (await fila(b.id)).email === 'zz-upd-b@x.com' && (await fila(b.id)).d === (await fila(a.id)).d);
  const c0 = await nueva({ email: 'zz-upd-borrada@x.com' });
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='DELETED' where id=$1`, c0.id);
  await up(b.id, { email: 'zz-upd-borrada@x.com' });
  t('email de una cuenta ELIMINADA: se libera y se puede usar', (await fila(b.id)).email === 'zz-upd-borrada@x.com' && (await fila(c0.id)).email.startsWith('__deleted_'));
  const c1 = await nueva({ email: 'zz-upd-borrada2@x.com' });
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='DELETED' where id=$1`, c1.id);
  await up(b.id, { email: 'zz-upd-borrada2@x.com', durationDays: 31 });
  t('lo mismo cuando se editan fechas a la vez', (await fila(b.id)).email === 'zz-upd-borrada2@x.com' && (await fila(b.id)).d === 31);

  console.log('— Eliminadas');
  await rechaza('editar datos de una cuenta eliminada → 400', () => up(c0.id, { notes: 'x' }), 400, 'eliminada');
  await rechaza('editar fechas de una cuenta eliminada → 400', () => up(c0.id, { durationDays: 10 }), 400, 'eliminada');

  console.log('— Fechas: cálculo del corte');
  const d = await nueva({ email: 'zz-upd-fechas@x.com', purchaseDate: '2026-01-31', periodMonths: 1 });
  let fd = await fila(d.id);
  t('base: 31-ene + 1 mes = 28-feb (28 días)', fd.p === '2026-01-31' && fd.c === '2026-02-28' && fd.d === 28);
  await up(d.id, { purchaseDate: '2026-03-05' });
  fd = await fila(d.id);
  t('cambiar SOLO la compra conserva los días (28): 05-mar + 28 = 02-abr', fd.p === '2026-03-05' && fd.d === 28 && fd.c === '2026-04-02', JSON.stringify(fd));
  await up(d.id, { periodMonths: 1 });
  fd = await fila(d.id);
  t('periodMonths 1 sobre 05-mar = 05-abr (31 días reales)', fd.c === '2026-04-05' && fd.d === 31, JSON.stringify(fd));
  await up(d.id, { purchaseDate: '2026-01-31', periodMonths: 1 });
  fd = await fila(d.id);
  t('compra 31-ene + 1 mes = 28-feb otra vez (28)', fd.c === '2026-02-28' && fd.d === 28);
  await up(d.id, { purchaseDate: '2028-01-31', periodMonths: 1 });
  t('año bisiesto: 31-ene-2028 + 1 mes = 29-feb (29)', (await fila(d.id)).c === '2028-02-29' && (await fila(d.id)).d === 29);
  await up(d.id, { purchaseDate: '2026-12-15', periodMonths: 3 });
  t('cruza de año: 15-dic + 3 meses = 15-mar', (await fila(d.id)).c === '2027-03-15' && (await fila(d.id)).d === 90);
  await up(d.id, { purchaseDate: '2026-02-16', durationDays: 30 });
  t('días exactos: 16-feb + 30 = 18-mar', (await fila(d.id)).c === '2026-03-18' && (await fila(d.id)).d === 30);
  await up(d.id, { durationDays: 180 });
  t('180 días ≠ 6 meses (16-feb + 180 = 15-ago)', (await fila(d.id)).c === '2026-08-15' && (await fila(d.id)).d === 180);
  await up(d.id, { periodMonths: 6 });
  t('6 meses = 16-ago (181 días)', (await fila(d.id)).c === '2026-08-16' && (await fila(d.id)).d === 181);
  t('el costo no se movió con tantos cambios de fecha', (await fila(d.id)).cost === '12.0000');
  await rechaza('meses y días a la vez → 400', () => up(d.id, { periodMonths: 1, durationDays: 30 }), 400);
  await rechaza('fecha 2026-02-31 → 400', () => up(d.id, { purchaseDate: '2026-02-31' }), 400);
  await rechaza('fecha basura → 400', () => up(d.id, { purchaseDate: 'ayer' }), 400);
  await rechaza('período gigante → 400', () => up(d.id, { purchaseDate: '9999-12-31', durationDays: 5000 }), 400);
  t('tras los rechazos nada cambió', (await fila(d.id)).c === '2026-08-16');

  console.log('— Kardex sigue a los cambios de días');
  const e = await nueva({ email: 'zz-upd-kardex@x.com', purchaseDate: iso(HOY), durationDays: 30 });
  const s0 = await stock(PLAT);
  await up(e.id, { durationDays: 40 });
  t('+10 días × 5 perfiles = +50 de stock', (await stock(PLAT)) - s0 === 50, `(${(await stock(PLAT)) - s0})`);
  await up(e.id, { durationDays: 25 });
  t('−15 días × 5 perfiles = −75', (await stock(PLAT)) - s0 === 50 - 75, `(${(await stock(PLAT)) - s0})`);
  const s1 = await stock(PLAT);
  await up(e.id, { notes: 'sin cambio de fechas' });
  await up(e.id, { durationDays: 25 });
  t('editar datos o repetir los mismos días no mueve el kardex', (await stock(PLAT)) === s1);
  await up(e.id, { purchaseDate: iso(addDays(HOY, 1)) });
  t('mover la compra 1 día hacia adelante (mismos días) no cambia lo que entra: el período de servicio es el mismo', (await stock(PLAT)) - s1 === 0, `(${(await stock(PLAT)) - s1})`);

  console.log('— Pasa a vencida: perfiles y ventas siguen al estado');
  const g = await nueva({ email: 'zz-upd-vence@x.com', purchaseDate: iso(HOY), durationDays: 30, profilesTotal: 4 });
  const pg = await perfiles(g.id);
  const pf = await prisma.accountProfile.findFirst({ where: { accountId: g.id, profileNo: 1 } });
  await prisma.accountProfile.update({ where: { id: pf.id }, data: { status: 'SOLD' } });
  const v1 = await prisma.streamingSale.create({ data: { companyId: company, platformId: PLAT, accountId: g.id, profileId: pf.id, customerId: customer.id, accountEmailSnapshot: g.email, profileNoSnapshot: 1, salePrice: '30', saleDate: HOY, daysAssigned: 30, cutoffDate: addDays(HOY, 10), costAtSale: '1', dailyCost: '0.03', status: 'ACTIVE' } });
  const sg0 = await stock(PLAT);
  await up(g.id, { purchaseDate: iso(addDays(HOY, -60)), durationDays: 30 });
  const fg = await fila(g.id);
  t('con el corte en el pasado la cuenta queda EXPIRED', fg.s === 'EXPIRED' && fg.c === iso(addDays(HOY, -30)), JSON.stringify(fg));
  t('perfiles libres → BLOCKED, el vendido sigue SOLD', JSON.stringify((await perfiles(g.id)).map((p) => p.s)) === JSON.stringify(['SOLD', 'BLOCKED', 'BLOCKED', 'BLOCKED']));
  const vv = await venta(v1.id);
  t('venta activa → PAUSED con sus días (10) y crédito (30/30×10 = 10)', vv.s === 'PAUSED' && vv.pd === 10 && Number(vv.cr) === 10 && vv.pa === true && vv.c === iso(addDays(HOY, 10)), JSON.stringify(vv));
  t('kardex: salen los días que quedaban (30 × 4 = 120)', sg0 - (await stock(PLAT)) === 120, `(${sg0 - (await stock(PLAT))})`);

  console.log('— Vuelve a estar vigente: se reanuda todo');
  const sg1 = await stock(PLAT);
  await up(g.id, { purchaseDate: iso(HOY), durationDays: 30 });
  const fg2 = await fila(g.id);
  t('vuelve a ACTIVE', fg2.s === 'ACTIVE' && fg2.c === iso(addDays(HOY, 30)));
  t('perfiles BLOCKED → AVAILABLE, el vendido sigue SOLD', JSON.stringify((await perfiles(g.id)).map((p) => p.s)) === JSON.stringify(['SOLD', 'AVAILABLE', 'AVAILABLE', 'AVAILABLE']));
  const vv2 = await venta(v1.id);
  t('venta PAUSED → ACTIVE con su corte intacto y sin pausa', vv2.s === 'ACTIVE' && vv2.c === iso(addDays(HOY, 10)) && vv2.pd === null && vv2.cr === null && vv2.pa === false && vv2.rs === 'NOT_APPLICABLE', JSON.stringify(vv2));
  t('kardex: vuelven los días (30 × 4 = 120)', (await stock(PLAT)) - sg1 === 120, `(${(await stock(PLAT)) - sg1})`);
  await up(g.id, { purchaseDate: iso(addDays(HOY, -60)), durationDays: 30 });
  await prisma.$executeRawUnsafe(`update streaming_sales set cutoff_date=$1 where id=$2`, HOY, v1.id);
  await up(g.id, { purchaseDate: iso(HOY), durationDays: 30 });
  t('si el corte de la venta es hoy al reanudar → renovación PENDING', (await venta(v1.id)).rs === 'PENDING');
  await up(g.id, { notes: 'x' });
  t('editar datos no toca perfiles ni ventas', (await fila(g.id)).s === 'ACTIVE' && (await venta(v1.id)).s === 'ACTIVE');

  console.log('— Vence hoy no es vencida');
  await up(g.id, { purchaseDate: iso(addDays(HOY, -30)), durationDays: 30 });
  t('corte = hoy → sigue ACTIVE (vence hoy)', (await fila(g.id)).s === 'ACTIVE' && (await fila(g.id)).c === iso(HOY));
  await up(g.id, { purchaseDate: iso(addDays(HOY, -31)), durationDays: 30 });
  t('corte = ayer → EXPIRED', (await fila(g.id)).s === 'EXPIRED');

  console.log('— Inactiva');
  const h = await nueva({ email: 'zz-upd-inactiva@x.com', purchaseDate: iso(HOY), durationDays: 30 });
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='INACTIVE' where id=$1`, h.id);
  await up(h.id, { purchaseDate: iso(addDays(HOY, -90)), durationDays: 30 });
  t('INACTIVE no cambia de estado por las fechas (aunque el corte esté en el pasado)', (await fila(h.id)).s === 'INACTIVE');
  await up(h.id, { purchaseDate: iso(HOY), durationDays: 30 });
  t('ni al volver a futuro', (await fila(h.id)).s === 'INACTIVE');

  console.log('— Cambio de plataforma');
  const i = await nueva({ email: 'zz-upd-plat@x.com', purchaseDate: iso(HOY), durationDays: 30, profilesTotal: 3 });
  const pi = await prisma.accountProfile.findFirst({ where: { accountId: i.id, profileNo: 1 } });
  await prisma.accountProfile.update({ where: { id: pi.id }, data: { status: 'SOLD' } });
  const vi = await prisma.streamingSale.create({ data: { companyId: company, platformId: PLAT, accountId: i.id, profileId: pi.id, customerId: customer.id, accountEmailSnapshot: i.email, profileNoSnapshot: 1, salePrice: '5', saleDate: HOY, daysAssigned: 30, cutoffDate: addDays(HOY, 30), costAtSale: '1', dailyCost: '0.03', status: 'ACTIVE' } });
  await rechaza('con venta vigente no se puede cambiar de plataforma → 400', () => up(i.id, { platformId: PLAT2 }), 400, 'ventas vigentes');
  t('y no cambió nada', (await fila(i.id)).plat === PLAT);
  await prisma.streamingSale.update({ where: { id: vi.id }, data: { status: 'CLOSED' } });
  const pa0 = await stock(PLAT), pb0 = await stock(PLAT2);
  await up(i.id, { platformId: PLAT2 });
  t('sin ventas vigentes sí cambia', (await fila(i.id)).plat === PLAT2);
  t('kardex: salen de la anterior y entran en la nueva las entradas de la cuenta (3 perfiles × 30)', pa0 - (await stock(PLAT)) === 90 && (await stock(PLAT2)) - pb0 === 90, `(${pa0 - (await stock(PLAT))}, ${(await stock(PLAT2)) - pb0})`);
  await rechaza('plataforma de otra empresa → 404', () => up(i.id, { platformId: otraEmp.plat }), 404, 'Plataforma');
  const i2 = await nueva({ email: 'zz-upd-plat-dup@x.com', platformId: PLAT2 });
  const i3 = await nueva({ email: 'zz-upd-plat-dup2@x.com' });
  await rechaza('mover a una plataforma donde ya existe ese email → 400', () => up(i3.id, { platformId: PLAT2, email: 'zz-upd-plat-dup@x.com' }), 400, 'Ya existe');
  await rechaza('(sin cambiar el email, ya existente en la otra plataforma)', async () => { await up(i3.id, { email: 'zz-upd-plat@x.com' }); await up(i3.id, { platformId: PLAT2 }); }, 400, 'Ya existe');

  console.log('— Concurrencia');
  const j = await nueva({ email: 'zz-upd-conc@x.com', purchaseDate: iso(HOY), durationDays: 30 });
  const sj0 = await stock(PLAT);
  await Promise.all([up(j.id, { durationDays: 40 }), up(j.id, { durationDays: 50 }), up(j.id, { durationDays: 20 })]);
  const fj = await fila(j.id);
  t('tres cambios simultáneos: queda uno de ellos y el kardex cuadra con él', [40, 50, 20].includes(fj.d) && (await stock(PLAT)) - sj0 === (fj.d - 30) * 5, `(d=${fj.d}, Δstock=${(await stock(PLAT)) - sj0})`);

  console.log('— Kardex consistente al final');
  for (const p of [PLAT, PLAT2]) t(`stock = suma de movimientos (${p === PLAT ? 'plataforma 1' : 'plataforma 2'})`, (await stock(p)) === (await sumMov(p)), `(${await stock(p)} vs ${await sumMov(p)})`);
  global.__c = customer.id;
})().catch((e) => { fail++; console.log('ERROR INESPERADO', e); }).finally(async () => {
  try {
    for (const P of [PLAT, PLAT2].filter(Boolean)) {
      await prisma.$executeRawUnsafe(`delete from streaming_sales where platform_id=$1`, P);
      await prisma.$executeRawUnsafe(`delete from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, P);
      await prisma.$executeRawUnsafe(`delete from cost_items where platform_id=$1`, P);
      await prisma.$executeRawUnsafe(`delete from account_reactivation_history where account_id in (select id from streaming_accounts where platform_id=$1)`, P);
      await prisma.$executeRawUnsafe(`delete from account_profiles where account_id in (select id from streaming_accounts where platform_id=$1)`, P);
      await prisma.$executeRawUnsafe(`delete from streaming_accounts where platform_id=$1`, P);
      await prisma.streamingPlatform.delete({ where: { id: P } });
    }
    await prisma.customer.deleteMany({ where: { name: 'ZZ-VERIF cliente upd' } });
  } catch (e) { console.log('Limpieza con problemas:', e.message); }
  const restos = await prisma.streamingPlatform.count({ where: { name: { startsWith: 'ZZ-VERIF-UPDATE' } } });
  console.log(`\n${ok} correctas, ${fail} con fallo | restos de prueba: ${restos}`);
  await prisma.$disconnect(); process.exit(fail ? 1 : 0);
});
