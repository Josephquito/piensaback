#!/usr/bin/env node
/**
 * Rellena customers.last_contact_at (solo donde está vacío; NUNCA pisa un valor) con la fecha del último
 * mensaje del cliente que registró el agente (contactos.ultimo_mensaje_cliente_en), por últimos 9 dígitos.
 * SIMULACIÓN por defecto. Con --apply guarda respaldo en revision/respaldos/ y escribe en una sola sentencia.
 * El agente se lee en SOLO LECTURA. Se niega a escribir en producción.
 *   set -a; . ./.env.dev; set +a; node scripts/clientes-ultimo-contacto.js [companyId=2] [--apply]
 */
const fs = require('fs'), path = require('path');
const { PrismaClient } = require('@prisma/client');
const company = Number(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 2);
const apply = process.argv.includes('--apply');
const AGENT_ENV = process.env.AGENT_ENV_FILE || path.join(__dirname, '../../../kommo-agent/.env');
const host = (u) => { try { return new URL(u).host; } catch { return ''; } };
const prod = fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').match(/^DATABASE_URL=["']?([^"'\n]+)/m)?.[1];
if (apply && host(process.env.DATABASE_URL) === host(prod)) { console.error('ABORTADO: DATABASE_URL apunta a producción.'); process.exit(3); }
const key = (t) => (t ?? '').replace(/\D/g, '').slice(-9);

(async () => {
  const prisma = new PrismaClient();
  const customers = await prisma.customer.findMany({ where: { companyId: company, lastContactAt: null }, select: { id: true, contact: true } });
  const url = fs.readFileSync(AGENT_ENV, 'utf8').match(/^DATABASE_URL=["']?([^"'\n]+)/m)?.[1];
  const { Client } = require(path.join(__dirname, '../../../kommo-agent/node_modules/pg'));
  const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await c.connect(); await c.query('BEGIN READ ONLY');
  const r = await c.query(`select telefono, ultimo_mensaje_cliente_en f from contactos where ultimo_mensaje_cliente_en is not null`);
  await c.query('ROLLBACK'); await c.end();
  const porClave = new Map();
  for (const f of r.rows) { const k = key(f.telefono); if (k.length >= 7 && (!porClave.has(k) || porClave.get(k) < f.f)) porClave.set(k, f.f); }

  const cambios = [];
  for (const cu of customers) { const k = key(cu.contact); const f = k.length >= 7 ? porClave.get(k) : null; if (f) cambios.push({ id: cu.id, fecha: f.toISOString() }); }
  console.log(`Empresa ${company} · ${apply ? 'APLICANDO' : 'SIMULACIÓN'} · sin último contacto: ${customers.length} · con dato en el agente: ${cambios.length}`);
  if (!apply) { console.log('\nNada modificado. Usa --apply para ejecutar.'); await prisma.$disconnect(); return; }

  const dir = path.join(__dirname, '../revision/respaldos'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `ultimo-contacto-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify({ company, nota: 'Antes, last_contact_at era NULL en todos estos ids', cambios }, null, 1));
  const n = await prisma.$executeRawUnsafe(
    `UPDATE customers c SET last_contact_at = v.f FROM unnest($1::int[], $2::timestamp[]) AS v(id, f) WHERE c.id = v.id AND c.last_contact_at IS NULL`,
    cambios.map((x) => x.id), cambios.map((x) => x.fecha));
  console.log(`Actualizados: ${n}`);
  await prisma.$disconnect();
})();
