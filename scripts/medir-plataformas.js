#!/usr/bin/env node
/**
 * Mide viajes SQL y tiempo de cada operación del CRUD de plataformas (servicio directo).
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/medir-plataformas.js [companyId=2] [repeticiones=5]
 * Crea plataformas "ZZ-PERF-…" y las borra. Se niega a correr contra producción.
 */
const fs = require('fs'), path = require('path');
// Producción = host de la base que usa el VPS. Se niega a correr contra ella.
const HOSTS_PRODUCCION = ['ep-frosty-recipe-akq3ulek'];
if (HOSTS_PRODUCCION.some((h) => (process.env.DATABASE_URL || '').includes(h))) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL (usa . ./.env.dev)'); process.exit(2); }
const { PrismaClient } = require('@prisma/client');
const { StreamingPlatformsService } = require('../dist/src/streaming-platforms/streaming-platforms.service');
const company = Number(process.argv[2] ?? 2), N = Number(process.argv[3] ?? 5);
const prisma = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let queries = 0; prisma.$on('query', () => queries++);
const svc = new StreamingPlatformsService(prisma);
const actor = { id: 1, role: 'ADMIN' };
(async () => {
  const [una] = await prisma.$queryRawUnsafe('select id from streaming_platforms where company_id=$1 order by id limit 1', company);
  const creadas = []; let n = 0;
  const ops = [
    ['listar', () => svc.findAll(company)],
    ['detalle', () => svc.findOne(una.id, company)],
    ['crear', async () => { const p = await svc.create({ name: `zz-perf-${Date.now()}-${n++}` }, company, actor); creadas.push(p.id); }],
    ['editar', () => svc.update(creadas[0], { active: true }, company, actor)],
  ];
  const med = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const out = [];
  for (const [nombre, fn] of ops) {
    await fn(); // calentamiento
    const t = [], q = [];
    for (let i = 0; i < N; i++) { const q0 = queries; const t0 = performance.now(); await fn(); t.push(performance.now() - t0); q.push(queries - q0); }
    out.push({ operación: nombre, viajes: med(q), 'ms (mediana)': Math.round(med(t)) });
  }
  // borrar: cada repetición borra una creada
  const t = [], q = [];
  for (let i = 0; i < Math.min(N, creadas.length - 1); i++) { const id = creadas.pop(); const q0 = queries; const t0 = performance.now(); await svc.remove(id, company, actor); t.push(performance.now() - t0); q.push(queries - q0); }
  out.push({ operación: 'eliminar', viajes: med(q), 'ms (mediana)': Math.round(med(t)) });
  for (const id of creadas) await svc.remove(id, company, actor);
  console.table(out);
  const quedan = await prisma.streamingPlatform.count({ where: { name: { startsWith: 'Zz-Perf' } } });
  console.log('restos de prueba:', quedan);
  await prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
