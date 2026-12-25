#!/usr/bin/env node
/**
 * Mide viajes SQL y tiempo de `StreamingAccountsService.create` (compra de cuenta nueva y reciclaje).
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/medir-cuentas-create.js [companyId=2] [repeticiones=5]
 * Usa una plataforma aislada "ZZ-PERF-CUENTAS" (así no toca el kardex real) y la borra al final.
 * Con ACC_NEW=1 manda el formato nuevo (periodDays/periodMonths, sin cutoffDate). Se niega a correr contra producción.
 */
const HOSTS_PRODUCCION = ['ep-frosty-recipe-akq3ulek'];
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL (usa . ./.env.dev)'); process.exit(2); }
if (HOSTS_PRODUCCION.some((h) => process.env.DATABASE_URL.includes(h))) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
const { PrismaClient } = require('@prisma/client');
const { KardexService } = require('../dist/src/kardex/kardex.service');
const { StreamingAccountsService } = require('../dist/src/streaming-account/streaming-accounts.service');
const company = Number(process.argv[2] ?? 2), N = Number(process.argv[3] ?? 5);
const NUEVO = process.env.ACC_NEW === '1';
const prisma = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let queries = 0; prisma.$on('query', () => queries++);
const svc = new StreamingAccountsService(prisma, new KardexService(prisma));
const hoy = () => { const d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); };
const iso = (d) => d.toISOString().slice(0, 10);
const med = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
(async () => {
  const plat = await prisma.streamingPlatform.create({ data: { companyId: company, name: 'ZZ-PERF-CUENTAS' } });
  const [sup] = await prisma.$queryRawUnsafe('select id from suppliers where company_id=$1 limit 1', company);
  const ids = [];
  const dto = (email) => {
    const base = { platformId: plat.id, supplierId: sup.id, email, password: 'x', profilesTotal: 5, purchaseDate: iso(hoy()), totalCost: '10' };
    return NUEVO ? { ...base, periodMonths: 1, notes: 'prueba' } : { ...base, durationDays: 30, cutoffDate: iso(new Date(hoy().getTime() + 30 * 86400000)), notes: 'prueba' };
  };
  const out = [];
  async function medir(nombre, fn) {
    await fn(true);
    const t = [], k = [];
    for (let i = 0; i < N; i++) { const q0 = queries; const t0 = performance.now(); await fn(false); t.push(performance.now() - t0); k.push(queries - q0); }
    out.push({ operación: nombre, viajes: med(k), 'ms (mediana)': Math.round(med(t)) });
  }
  let n = 0;
  await medir('crear cuenta nueva (5 perfiles)', async () => { const a = await svc.create(dto(`zz-perf-${Date.now()}-${n++}@x.com`), company, hoy()); ids.push(a.id); });
  // Reciclaje: se marca una cuenta como eliminada por SQL (fuera de la medición) y se vuelve a crear
  const email = 'zz-perf-reciclar@x.com';
  const base = await svc.create(dto(email), company, hoy()); ids.push(base.id);
  {
    const marcar = () => prisma.$executeRawUnsafe(`update streaming_accounts set status='DELETED' where id=$1`, base.id);
    await marcar(); await svc.create(dto(email), company, hoy()); // calentar
    const t = [], k = [];
    for (let i = 0; i < N; i++) {
      await marcar(); // preparación, no se mide
      const q0 = queries; const t0 = performance.now();
      await svc.create(dto(email), company, hoy());
      t.push(performance.now() - t0); k.push(queries - q0);
    }
    out.push({ operación: 'reciclar cuenta eliminada', viajes: med(k), 'ms (mediana)': Math.round(med(t)) });
  }
  console.table(out);
  // limpieza: movimientos, ítem de kardex, perfiles, cuentas, plataforma
  await prisma.$executeRawUnsafe(`delete from kardex_movements where company_id=$1 and item_id in (select id from cost_items where platform_id=$2)`, company, plat.id);
  await prisma.$executeRawUnsafe(`delete from cost_items where platform_id=$1`, plat.id);
  await prisma.$executeRawUnsafe(`delete from account_profiles where account_id in (select id from streaming_accounts where platform_id=$1)`, plat.id);
  await prisma.$executeRawUnsafe(`delete from account_reactivation_history where account_id in (select id from streaming_accounts where platform_id=$1)`, plat.id).catch(() => {});
  await prisma.$executeRawUnsafe(`delete from streaming_accounts where platform_id=$1`, plat.id);
  await prisma.streamingPlatform.delete({ where: { id: plat.id } });
  console.log('restos:', (await prisma.streamingPlatform.count({ where: { name: 'ZZ-PERF-CUENTAS' } })));
  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.streamingPlatform.deleteMany({ where: { name: 'ZZ-PERF-CUENTAS' } }).catch(() => {}); process.exit(1); });
