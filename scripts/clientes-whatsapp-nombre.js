#!/usr/bin/env node
/**
 * Rellena customers.whatsapp_name (solo donde está vacío; NUNCA pisa un valor).
 * Fuentes, en orden de prioridad:
 *   1) perfiles de WhatsApp que ya guardó el agente (contactos.nombre_perfil_whatsapp), por últimos 9 dígitos
 *   2) la nota que dejaba el bot en los clientes creados por él (origin = BOT)
 * SIMULACIÓN por defecto. Con --apply guarda respaldo en revision/respaldos/ y escribe.
 * El agente se lee en SOLO LECTURA (BEGIN READ ONLY). Se niega a escribir en producción.
 *   set -a; . ./.env.dev; set +a; node scripts/clientes-whatsapp-nombre.js [companyId=2] [--apply]
 */
const fs = require('fs'), path = require('path');
const { PrismaClient } = require('@prisma/client');
const company = Number(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 2);
const apply = process.argv.includes('--apply');
const AGENT_ENV = process.env.AGENT_ENV_FILE || path.join(__dirname, '../../../kommo-agent/.env');
const host = (u) => { try { return new URL(u).host; } catch { return ''; } };
const prod = fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').match(/^DATABASE_URL=["']?([^"'\n]+)/m)?.[1];
if (apply && host(process.env.DATABASE_URL) === host(prod)) { console.error('ABORTADO: DATABASE_URL apunta a producción.'); process.exit(3); }

const limpia = (v) => {
  const t = (v ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (t.length < 2 || /^cliente\s*\d*$/i.test(t) || /^[\d+\s-]+$/.test(t)) return null; // vacío, "Cliente N" o solo números
  return t;
};
const key = (t) => (t ?? '').replace(/\D/g, '').slice(-9);

(async () => {
  const prisma = new PrismaClient();
  const customers = await prisma.customer.findMany({ where: { companyId: company, whatsappName: null }, select: { id: true, contact: true, notes: true, origin: true } });

  // 1) agente (solo lectura)
  const porClave = new Map();
  if (fs.existsSync(AGENT_ENV)) {
    const url = fs.readFileSync(AGENT_ENV, 'utf8').match(/^DATABASE_URL=["']?([^"'\n]+)/m)?.[1];
    const { Client } = require(path.join(__dirname, '../../../kommo-agent/node_modules/pg'));
    const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
    await c.connect(); await c.query('BEGIN READ ONLY');
    const r = await c.query(`select telefono, nombre_perfil_whatsapp n from contactos where nombre_perfil_whatsapp is not null and btrim(nombre_perfil_whatsapp)<>''`);
    await c.query('ROLLBACK'); await c.end();
    for (const f of r.rows) { const k = key(f.telefono), n = limpia(f.n); if (k.length >= 7 && n) porClave.set(k, n); }
  } else console.log('(sin .env del agente: solo se usará la nota del bot)');

  const cambios = [];
  for (const c of customers) {
    const k = key(c.contact);
    let n = k.length >= 7 ? porClave.get(k) : null, fuente = 'agente';
    if (!n && c.origin === 'BOT') { n = limpia(c.notes); fuente = 'nota del bot'; }
    if (n) cambios.push({ id: c.id, nombre: n, fuente });
  }
  const por = (f) => cambios.filter((x) => x.fuente === f).length;
  console.log(`Empresa ${company} · ${apply ? 'APLICANDO' : 'SIMULACIÓN'} · clientes sin nombre de WhatsApp: ${customers.length}`);
  console.log(` - desde perfiles del agente: ${por('agente')}`);
  console.log(` - desde la nota del bot:     ${por('nota del bot')}`);
  console.log(` - sin dato disponible:       ${customers.length - cambios.length}`);
  if (!apply) { console.log('\nNada modificado. Usa --apply para ejecutar.'); await prisma.$disconnect(); return; }

  const dir = path.join(__dirname, '../revision/respaldos'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `whatsapp-nombre-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify({ company, nota: 'Antes de aplicar, whatsapp_name era NULL en todos estos ids', cambios }, null, 1));
  const n = await prisma.$executeRawUnsafe(
    `update customers c set whatsapp_name = v.n from unnest($1::int[], $2::text[]) as v(id, n) where c.id = v.id and c.company_id = $3 and c.whatsapp_name is null`,
    cambios.map((x) => x.id), cambios.map((x) => x.nombre), company);
  console.log(`Respaldo: ${file}\nActualizados: ${n}`);
  await prisma.$disconnect();
})();
