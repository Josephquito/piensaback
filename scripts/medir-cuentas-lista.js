#!/usr/bin/env node
/**
 * Mide la LISTA de cuentas: viajes SQL, tiempo y tamaño de la respuesta.
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/medir-cuentas-lista.js [companyId=2] [repeticiones=5]
 * Con ACC_NEW=1 mide el servicio nuevo (paginado: findPage); sin eso, el viejo (findAll(limit 1000)).
 * Solo lectura. Se niega a correr contra producción.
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
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
(async () => {
  const [c] = await prisma.$queryRawUnsafe(`select count(*)::int cuentas, (select count(*)::int from account_profiles p join streaming_accounts a on a.id=p.account_id where a.company_id=$1 and a.status<>'DELETED') perfiles, (select count(*)::int from streaming_sales where company_id=$1) ventas from streaming_accounts where company_id=$1 and status<>'DELETED'`, company);
  console.log('Datos de la empresa', company, c);
  const [plat] = await prisma.$queryRawUnsafe(`select platform_id id from streaming_accounts where company_id=$1 and status<>'DELETED' group by platform_id order by count(*) desc limit 1`, company);
  const ops = NUEVO ? [
    ['página 1 (50, por fecha de corte)', () => svc.findPage(company, { page: 1, limit: 50 }, hoy())],
    ['página 1 de la plataforma más grande', () => svc.findPage(company, { page: 1, limit: 50, platformId: plat.id }, hoy())],
    ['buscar texto ("gmail")', () => svc.findPage(company, { page: 1, limit: 50, search: 'gmail' }, hoy())],
    ['filtro: vencidas', () => svc.findPage(company, { page: 1, limit: 50, account: 'EXPIRED' }, hoy())],
    ['filtro: con perfiles disponibles', () => svc.findPage(company, { page: 1, limit: 50, profileAlert: 'AVAILABLE' }, hoy())],
    ['página 5', () => svc.findPage(company, { page: 5, limit: 50 }, hoy())],
  ] : [
    ['lista completa (limit 1000)', () => svc.findAll(company, 1000)],
    ['lista de la plataforma más grande', () => svc.findAll(company, 1000, plat.id)],
  ];
  const out = [];
  for (const [nombre, fn] of ops) {
    await fn();
    const t = [], k = []; let kb = 0, filas = 0;
    for (let i = 0; i < N; i++) { const q0 = queries; const t0 = performance.now(); const r = await fn(); t.push(performance.now() - t0); k.push(queries - q0); const arr = r.data ?? r; filas = arr.length; kb = Math.round(JSON.stringify(r).length / 1024); }
    out.push({ operación: nombre, filas, viajes: med(k), 'ms (mediana)': Math.round(med(t)), 'KB JSON': kb });
  }
  console.table(out);
  await prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
