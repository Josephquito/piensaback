#!/usr/bin/env node
/**
 * Mide viajes SQL y tiempo de editar una cuenta (`StreamingAccountUpdateService.update`) y de leerla (`findOne`).
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/medir-cuentas-update.js [companyId=2] [repeticiones=5]
 * Usa una plataforma aislada "ZZ-PERF-UPDATE" y la borra. Se niega a correr contra producción.
 */
const HOSTS_PRODUCCION = ['ep-frosty-recipe-akq3ulek'];
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL (usa . ./.env.dev)'); process.exit(2); }
if (HOSTS_PRODUCCION.some((h) => process.env.DATABASE_URL.includes(h))) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
const { PrismaClient } = require('@prisma/client');
const { KardexService } = require('../dist/src/kardex/kardex.service');
const { StreamingAccountsService } = require('../dist/src/streaming-account/streaming-accounts.service');
const { StreamingAccountUpdateService } = require('../dist/src/streaming-account/streaming-account-update.service');
const company = Number(process.argv[2] ?? 2), N = Number(process.argv[3] ?? 5);
const NUEVO = process.env.ACC_NEW === '1';
const prisma = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let queries = 0; prisma.$on('query', () => queries++);
const kardex = new KardexService(prisma);
const accounts = new StreamingAccountsService(prisma, kardex);
const upd = new StreamingAccountUpdateService(prisma, kardex, accounts);
const hoy = () => { const d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); };
const iso = (d) => d.toISOString().slice(0, 10);
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
(async () => {
  const plat = await prisma.streamingPlatform.create({ data: { companyId: company, name: 'ZZ-PERF-UPDATE' } });
  const sups = await prisma.$queryRawUnsafe('select id from suppliers where company_id=$1 order by id limit 2', company);
  const base = { platformId: plat.id, supplierId: sups[0].id, email: 'zz-perf-update@x.com', password: 'x', profilesTotal: 5, purchaseDate: iso(hoy()), totalCost: '10' };
  const acc = await accounts.create(NUEVO ? { ...base, periodMonths: 1 } : { ...base, durationDays: 30, cutoffDate: iso(new Date(hoy().getTime() + 30 * 86400000)) }, company, hoy());
  let n = 0;
  const ops = [
    ['leer la cuenta (findOne)', () => accounts.findOne(acc.id, company)],
    ['editar solo notas', () => upd.update(acc.id, { notes: 'n' + n++ }, company, hoy())],
    ['editar email', () => upd.update(acc.id, { email: `zz-perf-update-${n++}@x.com` }, company, hoy())],
    ['editar clave + proveedor', () => upd.update(acc.id, { password: 'p' + n++, supplierId: sups[n % 2].id }, company, hoy())],
    ['cambiar fecha de compra (mueve kardex)', () => upd.update(acc.id, { purchaseDate: iso(new Date(hoy().getTime() - (n++ % 5) * 86400000)) }, company, hoy())],
    ['cambiar días (mueve kardex)', () => upd.update(acc.id, { durationDays: 30 + (n++ % 7) }, company, hoy())],
  ];
  const out = [];
  for (const [nombre, fn] of ops) {
    await fn();
    const t = [], k = [];
    for (let i = 0; i < N; i++) { const q0 = queries; const t0 = performance.now(); await fn(); t.push(performance.now() - t0); k.push(queries - q0); }
    out.push({ operación: nombre, viajes: med(k), 'ms (mediana)': Math.round(med(t)) });
  }
  console.table(out);
  await prisma.$executeRawUnsafe(`delete from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, plat.id);
  await prisma.$executeRawUnsafe(`delete from cost_items where platform_id=$1`, plat.id);
  await prisma.$executeRawUnsafe(`delete from account_profiles where account_id in (select id from streaming_accounts where platform_id=$1)`, plat.id);
  await prisma.$executeRawUnsafe(`delete from streaming_accounts where platform_id=$1`, plat.id);
  await prisma.streamingPlatform.delete({ where: { id: plat.id } });
  console.log('restos:', await prisma.streamingPlatform.count({ where: { name: 'ZZ-PERF-UPDATE' } }));
  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$executeRawUnsafe(`delete from streaming_accounts where platform_id in (select id from streaming_platforms where name='ZZ-PERF-UPDATE')`).catch(() => {}); await prisma.streamingPlatform.deleteMany({ where: { name: 'ZZ-PERF-UPDATE' } }).catch(() => {}); process.exit(1); });
