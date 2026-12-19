#!/usr/bin/env node
/**
 * Prueba de concurrencia de createFromBot (cola "Cliente N"). ESCRIBE en la BD de DESARROLLO
 * (clientes de prueba con teléfonos +59399900xxxx que se borran al final). Aborta si apunta a producción.
 *   set -a; . ./.env.dev; set +a; node scripts/verificar-cola-bot.js <worker|main> [n]
 * "main" lanza 2 procesos "worker" en paralelo y verifica el resultado.
 */
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const host = (u) => { try { return new URL(u).host; } catch { return ''; } };
const prod = fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').match(/^DATABASE_URL=["']?([^"'\n]+)/m)?.[1];
if (host(process.env.DATABASE_URL) === host(prod)) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
process.env.BOT_COMPANY_ID = '2';
const { PrismaClient } = require('@prisma/client');
const { CustomersService } = require('../dist/src/customers/customers.service');
const prisma = new PrismaClient();
// Rango de prueba +5939770001xx/+5939770002xx. Se verifica que esté vacío y la limpieza solo borra
// clientes con ESA marca (rango de teléfono verificado vacío + origin BOT) y sin ventas.
const PREF = '+59397700';
const esPrueba = { companyId: 2, contact: { startsWith: PREF }, origin: 'BOT', sales: { none: {} } }; // el rango se verifica vacío antes de empezar

if (process.argv[2] === 'worker') {
  const base = Number(process.argv[3]);
  const svc = new CustomersService(prisma, {}, {});
  const log = console.log; console.log = () => {};
  Promise.all(Array.from({ length: 15 }, (_, i) => svc.createFromBot({ name: `WA Prueba ${base + i}`, contact: `09${String(77000000 + base + i)}` })))
    .then((r) => { console.log = log; process.stdout.write(JSON.stringify(r.map((x) => [x.ok, x.created]))); })
    .catch((e) => { console.log = log; process.stderr.write(String(e)); process.exit(1); })
    .finally(() => prisma.$disconnect());
} else {
  (async () => {
    const run = (b) => new Promise((res, rej) => { let o = '', e = ''; const p = spawn('node', [__filename, 'worker', String(b)], { env: process.env }); p.stdout.on('data', (d) => (o += d)); p.stderr.on('data', (d) => (e += d)); p.on('close', (c) => (c ? rej(new Error(e)) : res(JSON.parse(o)))); });
    const previos = await prisma.customer.count({ where: { companyId: 2, contact: { startsWith: PREF } } });
    if (previos) { console.error(`ABORTADO: el rango de prueba ya tiene ${previos} clientes`); process.exit(4); }
    const antes = await prisma.customer.count({ where: { companyId: 2 } });
    const [mx0] = await prisma.$queryRawUnsafe(`select max(substring(lower(name) from '^cliente\\s+([0-9]+)$')::bigint) m from customers where company_id=2 and lower(name) ~ '^cliente\\s+[0-9]+$'`);
    let ok = true; const chk = (n, c, x = '') => { if (!c) ok = false; console.log(c ? '  ✓' : '  ✗', n, c ? '' : x); };
    try {
      const [a, b] = await Promise.all([run(100), run(200)]); // 2 procesos × 15 llamadas simultáneas = 30
      chk('30 llamadas simultáneas sin error', a.length + b.length === 30);
      chk('las 30 se crearon', [...a, ...b].every(([ok2, cr]) => ok2 && cr));
      const rows = await prisma.$queryRawUnsafe(`select name from customers where company_id=2 and contact like '${PREF}%' and whatsapp_name like 'WA Prueba%' order by id`);
      chk('30 clientes guardados (ninguno se perdió)', rows.length === 30, rows.length);
      const nums = rows.map((r) => Number(r.name.replace(/\D/g, ''))).sort((x, y) => x - y);
      chk('30 números distintos', new Set(nums).size === 30);
      const start = Number(mx0.m) + 1;
      chk(`consecutivos sin huecos (${start}…${start + 29})`, nums.every((n, i) => n === start + i), nums.join(','));
      const [r2] = await Promise.all([run(100)]); // mismos teléfonos otra vez → ninguno nuevo
      chk('repetir los mismos teléfonos NO crea duplicados', r2.every(([ok2, cr]) => ok2 && !cr));
      const n2 = await prisma.customer.count({ where: { companyId: 2, contact: { startsWith: PREF } } });
      chk('sigue habiendo 30', n2 === 30, n2);
      const wa = await prisma.customer.count({ where: { companyId: 2, contact: { startsWith: PREF }, whatsappName: { startsWith: 'WA Prueba' } } });
      chk('el nombre de WhatsApp se guardó en whatsappName', wa === 30, wa);
      const org = await prisma.customer.count({ where: { companyId: 2, contact: { startsWith: PREF }, origin: 'BOT' } });
      chk('el sistema los marca origin = BOT', org === 30, org);

      // El nombre de WhatsApp se mantiene al día cada vez que escribe
      const svc = new CustomersService(prisma, {}, {});
      const log = console.log; console.log = () => {};
      const tel = '0977000100';
      const c0 = await prisma.customer.findFirst({ where: { companyId: 2, contact: '+593977000100' }, select: { id: true, updatedAt: true, whatsappName: true } });
      const igual = await svc.createFromBot({ name: c0.whatsappName, contact: tel });
      const c1 = await prisma.customer.findUnique({ where: { id: c0.id }, select: { updatedAt: true } });
      const cambia = await svc.createFromBot({ name: 'Nombre Nuevo Ñandú 🙂', contact: '593977000100' });
      const c2 = await prisma.customer.findUnique({ where: { id: c0.id }, select: { whatsappName: true, name: true } });
      const vacio = await svc.createFromBot({ name: '   ', contact: '+593 97 700 0100' }).catch((e) => ({ error: String(e) }));
      const c3 = await prisma.customer.findUnique({ where: { id: c0.id }, select: { whatsappName: true } });
      console.log = log;
      chk('mismo nombre: no escribe (updatedAt igual) y no crea otro', igual.created === false && igual.nameUpdated === false && +c1.updatedAt === +c0.updatedAt, JSON.stringify(igual));
      chk('nombre cambió: se actualiza (aunque llegue en otro formato de teléfono)', cambia.created === false && cambia.nameUpdated === true && c2.whatsappName === 'Nombre Nuevo Ñandú 🙂', JSON.stringify(cambia));
      chk('el nombre del sistema "Cliente N" no cambia', /^Cliente \d+$/.test(c2.name), c2.name);
      chk('nombre vacío NO borra el existente', c3.whatsappName === 'Nombre Nuevo Ñandú 🙂', JSON.stringify([vacio, c3]));
      const notes = await prisma.customer.count({ where: { companyId: 2, contact: { startsWith: PREF }, notes: { not: null } } });
      chk('ya no se usa notes para el nombre', notes === 0, notes);
    } finally {
      await prisma.customer.deleteMany({ where: esPrueba });
      const despues = await prisma.customer.count({ where: { companyId: 2 } });
      console.log(`  limpieza: clientes ${antes} → ${despues}`);
      await prisma.$disconnect();
    }
    process.exit(ok ? 0 : 1);
  })();
}
