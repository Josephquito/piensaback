#!/usr/bin/env node
/**
 * Mide viajes SQL y tiempo de cada operación del módulo proveedores (servicio directo).
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/medir-proveedores.js [companyId=2] [repeticiones=5]
 * Crea proveedores "ZZ-PERF-…" y los borra. Se niega a correr contra producción.
 * Funciona con la versión vieja y la nueva del servicio (findAll nuevo recibe paginación).
 */
const HOSTS_PRODUCCION = ['ep-frosty-recipe-akq3ulek'];
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL (usa . ./.env.dev)'); process.exit(2); }
if (HOSTS_PRODUCCION.some((h) => process.env.DATABASE_URL.includes(h))) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
const { PrismaClient } = require('@prisma/client');
const { SuppliersService } = require('../dist/src/suppliers/suppliers.service');
const company = Number(process.argv[2] ?? 2), N = Number(process.argv[3] ?? 5);
const prisma = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let queries = 0; prisma.$on('query', () => queries++);
const svc = new SuppliersService(prisma, {}, {});
const q = (o) => ({ page: 1, limit: 50, sortBy: 'name', sortOrder: 'asc', ...o });
(async () => {
  const [top] = await prisma.$queryRawUnsafe('select supplier_id id from streaming_accounts where company_id=$1 group by supplier_id order by count(*) desc limit 1', company);
  const creados = []; let n = 0;
  const ops = [
    ['listar (50)', () => svc.findAll(company, q({}))],
    ['listar ordenado por última compra', () => svc.findAll(company, q({ sortBy: 'lastPurchaseAt', sortOrder: 'desc' }))],
    ['buscar texto', () => svc.findAll(company, q({ search: 'a' }))],
    ['detalle', () => svc.findOne(top.id, company)],
    ['cuentas del proveedor (el de más cuentas)', () => svc.accountsBySupplier(top.id, company)],
    ['crear', async () => { const s = await svc.create({ name: `ZZ-PERF-${Date.now()}-${n++}`, contact: '0999999999' }, company); creados.push(s.id); }],
    ['editar (notas)', () => svc.update(creados[0], { notes: 'prueba ' + Date.now() }, company)],
  ];
  const med = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const out = [];
  for (const [nombre, fn] of ops) {
    await fn();
    const t = [], k = [];
    for (let i = 0; i < N; i++) { const q0 = queries; const t0 = performance.now(); await fn(); t.push(performance.now() - t0); k.push(queries - q0); }
    out.push({ operación: nombre, viajes: med(k), 'ms (mediana)': Math.round(med(t)) });
  }
  const t = [], k = [];
  for (let i = 0; i < Math.min(N, creados.length - 1); i++) { const id = creados.pop(); const q0 = queries; const t0 = performance.now(); await svc.remove(id, company); t.push(performance.now() - t0); k.push(queries - q0); }
  out.push({ operación: 'eliminar', viajes: med(k), 'ms (mediana)': Math.round(med(t)) });
  for (const id of creados) await svc.remove(id, company);
  console.table(out);
  console.log('restos de prueba:', await prisma.supplier.count({ where: { name: { startsWith: 'ZZ-PERF' } } }));
  await prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
