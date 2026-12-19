#!/usr/bin/env node
/**
 * Limpieza de datos de clientes (C-03, C-06). SIMULACIÓN por defecto.
 *   set -a; . ./.env.dev; set +a; node scripts/clientes-datos.js [companyId=2] [--apply]
 * Con --apply: guarda respaldo JSON en revision/respaldos/ y luego modifica.
 * Se niega a correr si DATABASE_URL apunta al mismo host que producción (.env).
 * NO borra ni une clientes; solo normaliza teléfonos y recalcula lastPurchaseAt.
 */
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const { normalizeContact } = require('../dist/src/customers/phone.util');

const company = Number(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 2);
const apply = process.argv.includes('--apply');

const host = (u) => { try { return new URL(u).host; } catch { return ''; } };
const prodEnv = fs.existsSync(path.join(__dirname, '../.env')) ? fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').match(/^DATABASE_URL=["']?([^"'\n]+)/m)?.[1] : '';
if (host(process.env.DATABASE_URL) && host(process.env.DATABASE_URL) === host(prodEnv)) {
  console.error('ABORTADO: DATABASE_URL apunta a producción.'); process.exit(3);
}

const prisma = new PrismaClient();
(async () => {
  const customers = await prisma.customer.findMany({ where: { companyId: company }, select: { id: true, contact: true, lastPurchaseAt: true } });
  const maxSale = new Map((await prisma.streamingSale.groupBy({ by: ['customerId'], where: { companyId: company }, _max: { saleDate: true } })).map((r) => [r.customerId, r._max.saleDate]));

  const phones = customers.map((c) => ({ id: c.id, old: c.contact, neu: normalizeContact(c.contact) })).filter((x) => x.old !== x.neu);
  const lastp = customers.filter((c) => maxSale.has(c.id) && +maxSale.get(c.id) !== +(c.lastPurchaseAt ?? 0))
    .map((c) => ({ id: c.id, old: c.lastPurchaseAt, neu: maxSale.get(c.id) }));
  const huerfanos = customers.filter((c) => c.lastPurchaseAt && !maxSale.has(c.id)).length;

  console.log(`Empresa ${company} · ${apply ? 'APLICANDO' : 'SIMULACIÓN'} · ${customers.length} clientes`);
  console.log(` - teléfonos a normalizar: ${phones.length}`);
  console.log(` - lastPurchaseAt a recalcular: ${lastp.length}`);
  console.log(` - lastPurchaseAt sin ventas (NO se tocan, van al txt de revisión): ${huerfanos}`);
  if (!apply) { console.log('\nNada modificado. Usa --apply para ejecutar.'); return; }

  const dir = path.join(__dirname, '../revision/respaldos'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `clientes-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify({ company, phones, lastPurchaseAt: lastp }, null, 1));
  console.log(`Respaldo: ${file}`);

  // En lote (2 sentencias) y atómico: o se aplica todo o nada
  const [r1, r2] = await prisma.$transaction([
    prisma.$executeRawUnsafe(
      `update customers c set contact = v.contact from unnest($1::int[], $2::text[]) as v(id, contact) where c.id = v.id and c.company_id = $3`,
      phones.map((x) => x.id), phones.map((x) => x.neu), company),
    prisma.$executeRawUnsafe(
      `update customers c set last_purchase_at = v.d from unnest($1::int[], $2::timestamp[]) as v(id, d) where c.id = v.id and c.company_id = $3`,
      lastp.map((x) => x.id), lastp.map((x) => x.neu), company),
  ]);
  console.log(`Teléfonos actualizados: ${r1} · lastPurchaseAt actualizados: ${r2}`);
  console.log('Listo.');
})().finally(() => prisma.$disconnect());
