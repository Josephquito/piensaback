#!/usr/bin/env node
/**
 * Prueba la capa de autenticación/autorización contra el back LOCAL (http://localhost:3001) y la BD de DESARROLLO.
 * Cambia datos temporalmente (estado de usuario/empresa, un permiso) y SIEMPRE los restaura. Aborta si es producción.
 *   set -a; . ./.env.dev; set +a; node scripts/verificar-auth.js
 */
const fs = require('fs'), path = require('path');
const host = (u) => { try { return new URL(u).host; } catch { return ''; } };
const prod = fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').match(/^DATABASE_URL=["']?([^"'\n]+)/m)?.[1];
if (host(process.env.DATABASE_URL) === host(prod)) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
const jwt = require('jsonwebtoken');
const { PrismaClient } = require('@prisma/client');
const B = process.env.BACK_URL || 'http://localhost:3001';
const p = new PrismaClient();
let ok = 0, fail = 0;
const chk = (n, c, x = '') => { c ? ok++ : fail++; console.log(c ? '  ✓' : '  ✗', n, c ? '' : x); };
const tok = (sub, o = {}) => jwt.sign({ sub }, process.env.JWT_SECRET, { expiresIn: '10m', ...o });
const get = async (u, token, company) => { const h = {}; if (token) h.Authorization = `Bearer ${token}`; if (company !== undefined) h['x-company-id'] = String(company); const r = await fetch(B + u, { headers: h }); return r.status; };

(async () => {
  const users = await p.$queryRawUnsafe(`select id, base_role::text r from users order by id`);
  const admin = users.find((u) => u.r === 'ADMIN' && true);
  const co2 = await p.company.findUnique({ where: { id: 2 }, select: { ownerUserId: true } });
  const owner = co2.ownerUserId;
  const otro = users.find((u) => u.r === 'ADMIN' && u.id !== owner);
  const emp = users.find((u) => u.r === 'EMPLOYEE');
  const sup = users.find((u) => u.r === 'SUPERADMIN');
  const R = '/customers/next-number'; // requiere CUSTOMERS:READ + empresa

  console.log('Sesión');
  chk('sin token → 401', (await get(R, null, 2)) === 401);
  chk('token basura → 401', (await get(R, 'x.y.z', 2)) === 401);
  chk('token expirado → 401', (await get(R, tok(owner, { expiresIn: -10 }), 2)) === 401);
  chk('token firmado con otra llave → 401', (await get(R, jwt.sign({ sub: owner }, 'otra-llave'), 2)) === 401);
  chk('usuario que no existe → 401', (await get(R, tok(99999999), 2)) === 401);
  chk('token sin sub → 401', (await get(R, jwt.sign({}, process.env.JWT_SECRET), 2)) === 401);

  console.log('Empresa');
  chk('dueño (ADMIN) accede a su empresa → 200', (await get(R, tok(owner), 2)) === 200);
  chk('sin x-company-id → 400', (await get(R, tok(owner))) === 400);
  chk('x-company-id inválido (abc) → 400', (await get(R, tok(owner), 'abc')) === 400);
  chk('x-company-id inválido (-5) → 400', (await get(R, tok(owner), -5)) === 400);
  chk('empresa que no existe → 404', (await get(R, tok(owner), 999999)) === 404);
  chk('ADMIN que NO es dueño de la empresa → 404', otro ? (await get(R, tok(otro.id), 2)) === 404 : true);
  chk('ADMIN accede a la suya (otra empresa) → 200', otro ? (await get(R, tok(otro.id), 5)) === 200 : true);
  chk('el dueño no entra a la empresa de otro → 404', otro ? (await get(R, tok(owner), 5)) === 404 : true);
  chk('SUPERADMIN no tiene contexto de empresa → 403', sup ? (await get(R, tok(sup.id), 2)) === 403 : true);
  if (emp) {
    chk('EMPLEADO miembro con permiso → 200', (await get(R, tok(emp.id), 2)) === 200);
    chk('EMPLEADO en empresa donde no es miembro → 404', (await get(R, tok(emp.id), 1)) === 404);
  }

  console.log('Cambios que deben regir de inmediato (se restauran)');
  const restore = [];
  try {
    if (emp) {
      const perm = await p.$queryRawUnsafe(`select up.user_id, up.permission_id from user_permissions up join permissions pr on pr.id=up.permission_id where up.user_id=${emp.id} and pr.key='CUSTOMERS:READ'`);
      if (perm[0]) {
        await p.$executeRawUnsafe(`delete from user_permissions where user_id=${perm[0].user_id} and permission_id=${perm[0].permission_id}`);
        restore.push(() => p.$executeRawUnsafe(`insert into user_permissions (user_id, permission_id) values (${perm[0].user_id}, ${perm[0].permission_id})`));
        chk('permiso revocado → 403 en la siguiente petición', (await get(R, tok(emp.id), 2)) === 403);
        await restore.pop()(); // se devuelve el permiso para no mezclar con las pruebas siguientes
        chk('permiso devuelto → 200 de nuevo', (await get(R, tok(emp.id), 2)) === 200);
      }
      await p.$executeRawUnsafe(`update users set status='INACTIVE' where id=${emp.id}`);
      restore.push(() => p.$executeRawUnsafe(`update users set status='ACTIVE' where id=${emp.id}`));
      chk('usuario inactivado → 403', (await get(R, tok(emp.id), 2)) === 403);
      await p.$executeRawUnsafe(`update users set status='BLOCKED' where id=${emp.id}`);
      chk('usuario bloqueado → 403', (await get(R, tok(emp.id), 2)) === 403);
      await p.$executeRawUnsafe(`update users set status='ACTIVE' where id=${emp.id}`);
      await p.$executeRawUnsafe(`update company_users set status='INACTIVE' where user_id=${emp.id} and company_id=2`);
      restore.push(() => p.$executeRawUnsafe(`update company_users set status='ACTIVE' where user_id=${emp.id} and company_id=2`));
      chk('empleado desactivado en la empresa → 404', (await get(R, tok(emp.id), 2)) === 404);
    }
    await p.$executeRawUnsafe(`update companies set status='INACTIVE' where id=5`);
    restore.push(() => p.$executeRawUnsafe(`update companies set status='ACTIVE' where id=5`));
    if (otro) chk('empresa inactiva → 404 aun siendo su dueño', (await get(R, tok(otro.id), 5)) === 404);
  } finally {
    for (const r of restore.reverse()) await r();
  }
  if (emp) chk('todo restaurado: el empleado vuelve a entrar → 200', (await get(R, tok(emp.id), 2)) === 200);

  console.log('Rutas públicas y del bot');
  chk('POST /auth/login con datos vacíos → 400 (validación), no 500', (await fetch(B + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status === 400);
  chk('from-bot sin llave → 401', (await fetch(B + '/customers/from-bot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x', contact: '0991112233' }) })).status === 401);

  console.log(`\n${ok} correctas, ${fail} fallidas`);
  await p.$disconnect();
  process.exit(fail ? 1 : 0);
})();
