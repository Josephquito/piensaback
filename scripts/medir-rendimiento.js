#!/usr/bin/env node
/**
 * Mide CUÁNTAS consultas SQL y CUÁNTO tarda cada operación de un módulo (llama a los servicios directamente).
 * Reutilizable: copia el bloque OPERACIONES para otro módulo. Ver docs/06-rendimiento.md
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/medir-rendimiento.js [companyId=2] [repeticiones=5]
 * Escribe datos de prueba (cliente "ZZ-PERF-…") y los borra al final. Se niega a correr contra producción.
 */
const fs = require('fs'), path = require('path');
const host = (u) => { try { return new URL(u).host; } catch { return ''; } };
const prod = fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').match(/^DATABASE_URL=["']?([^"'\n]+)/m)?.[1];
if (host(process.env.DATABASE_URL) === host(prod)) { console.error('ABORTADO: apunta a producción'); process.exit(3); }

const { PrismaClient } = require('@prisma/client');
const { CustomersService } = require('../dist/src/customers/customers.service');
const { CustomersProfileService } = require('../dist/src/customers/customers-profile.service');
const company = Number(process.argv[2] ?? 2), N = Number(process.argv[3] ?? 5);

const prisma = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let queries = 0; prisma.$on('query', () => queries++);
const stubUser = { id: 1, role: 'ADMIN' };
const svc = new CustomersService(prisma, {}, {});
const profile = new CustomersProfileService(prisma);
const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
const q = (o) => ({ page: 1, limit: 50, sortBy: 'name', sortOrder: 'asc', ...o });

(async () => {
  const [conVentas] = await prisma.$queryRawUnsafe(`select c.id, c.name, c.contact from customers c where company_id=$1 and exists(select 1 from streaming_sales s where s.customer_id=c.id) order by (select count(*) from streaming_sales s where s.customer_id=c.id) desc limit 1`, company);
  const clave = conVentas.contact.replace(/\D/g, '').slice(-9);
  let creado = null, n = 0;
  const OPERACIONES = [
    ['listar (sin filtros, 50)', () => svc.findAll(company, q({}))],
    ['listar ordenado por última compra', () => svc.findAll(company, q({ sortBy: 'lastPurchaseAt', sortOrder: 'desc' }))],
    ['listar filtro estado=ACTIVE', () => svc.findAll(company, q({ status: 'ACTIVE' }))],
    ['listar filtro estado=EXPIRED', () => svc.findAll(company, q({ status: 'EXPIRED' }))],
    ['listar filtro estado=PROSPECT', () => svc.findAll(company, q({ status: 'PROSPECT' }))],
    ['buscar por nombre ("Cliente 12")', () => svc.findAll(company, q({ search: 'Cliente 12' }))],
    ['buscar por teléfono (9 dígitos)', () => svc.findAll(company, q({ search: '0' + clave }))],
    ['buscar texto sin resultado', () => svc.findAll(company, q({ search: 'zzzzzzzz' }))],
    ['detalle (findOne)', () => svc.findOne(conVentas.id, company)],
    ['perfil 360 (cliente con más ventas)', () => profile.getProfile(conVentas.id, company, today)],
    ['historial (cliente con más ventas)', () => svc.getHistory(conVentas.id, company, q({}))],
    ['buscar cliente por teléfono (by-phone)', () => profile.findByPhone(company, '0' + clave)],
    ['siguiente número "Cliente N"', () => svc.getNextCustomerNumber(company)],
    ['crear cliente', async () => { creado = await svc.create({ name: `ZZ-PERF-${Date.now()}-${n++}`, contact: '0977' + String(Math.floor(Math.random() * 1e6)).padStart(6, '0') }, company, stubUser); aLimpiar.push(creado.id); }],
    ['editar cliente (nombre WhatsApp)', async () => svc.update(conVentas.id, { whatsappName: 'Prueba rendimiento' }, company, stubUser)],
    ['bot: mensaje de cliente existente', () => { process.env.BOT_COMPANY_ID = String(company); return svc.createFromBot({ name: 'Prueba rendimiento', contact: '0' + clave }); }],
  ];
  const original = (await prisma.customer.findUnique({ where: { id: conVentas.id }, select: { whatsappName: true } })).whatsappName;
  const out = [];
  const aLimpiar = []; // clientes de prueba: se borran FUERA de la medición
  const log = console.log; 
  try {
    await prisma.$queryRaw`select 1`; // calienta la conexión
    for (const [nombre, fn] of OPERACIONES) {
      const t = [], qs = [];
      for (let i = 0; i < N; i++) { queries = 0; console.log = () => {}; const s = performance.now(); await fn(); t.push(performance.now() - s); console.log = log; qs.push(queries); }
      t.sort((a, b) => a - b);
      out.push({ operación: nombre, consultas: Math.max(...qs), 'mediana ms': Math.round(t[Math.floor(N / 2)]), 'mejor ms': Math.round(t[0]) });
    }
  } finally {
    console.log = log;
    await prisma.customer.update({ where: { id: conVentas.id }, data: { whatsappName: original } });
    await prisma.customer.deleteMany({ where: { companyId: company, name: { startsWith: 'ZZ-PERF-' }, sales: { none: {} } } });
  }
  const viaje = []; for (let i = 0; i < 5; i++) { const s = performance.now(); await prisma.$queryRaw`select 1`; viaje.push(performance.now() - s); }
  console.log(`Viaje de ida y vuelta a la BD: ~${Math.round(viaje.sort((a, b) => a - b)[2])} ms · repeticiones: ${N}`);
  console.table(out);
  await prisma.$disconnect();
})();
