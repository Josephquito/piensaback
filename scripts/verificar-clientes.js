#!/usr/bin/env node
/**
 * Verificación del módulo clientes contra la BD (SOLO LECTURA).
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/verificar-clientes.js [companyId=2]
 */
const assert = require('assert');
const { PrismaClient } = require('@prisma/client');
const { normalizeContact, phoneKey } = require('../dist/src/customers/phone.util');
const { resolveCustomerStatus } = require('../dist/src/customers/customer-status.util');
const { computeFinance } = require('../dist/src/customers/customer-finance.util');
const { CustomersProfileService } = require('../dist/src/customers/customers-profile.service');

const company = Number(process.argv[2] ?? 2);
const prisma = new PrismaClient();
let ok = 0, fail = 0;
const t = (nombre, fn) => Promise.resolve().then(fn).then(
  () => { ok++; console.log('  ✓', nombre); },
  (e) => { fail++; console.log('  ✗', nombre, '→', e.message); });

(async () => {
  console.log('Teléfonos');
  const casos = [
    ['0991234567', '+593991234567'], ['991234567', '+593991234567'],
    ['593991234567', '+593991234567'], ['+593 99 123 4567', '+593991234567'],
    ['+593-99-123-4567', '+593991234567'], ['00593991234567', '+593991234567'],
    ['+1 (555) 123-4567', '+15551234567'], ['  ', ''], ['Ana@Mail.com', 'ana@mail.com'],
    ['12345', '12345'],
  ];
  for (const [i, o] of casos) await t(`${JSON.stringify(i)} → ${o}`, () => assert.strictEqual(normalizeContact(i), o));
  await t('phoneKey iguala formatos', () => {
    const k = ['0991234567', '+593991234567', '593991234567'].map(phoneKey);
    assert.ok(k.every((x) => x === '991234567'));
  });
  await t('idempotente', () => casos.forEach(([i]) => assert.strictEqual(normalizeContact(normalizeContact(i)), normalizeContact(i))));

  console.log('Estados');
  const E = (n, s) => resolveCustomerStatus(n, s);
  await t('sin ventas = PROSPECT', () => assert.strictEqual(E(0, []).customerStatus, 'PROSPECT'));
  await t('ACTIVE = ACTIVE', () => assert.deepStrictEqual(E(2, ['ACTIVE']), { customerStatus: 'ACTIVE', inReplacement: false }));
  await t('solo PAUSED = ACTIVE en reposición', () => assert.deepStrictEqual(E(1, ['PAUSED']), { customerStatus: 'ACTIVE', inReplacement: true }));
  await t('ACTIVE+PAUSED = ACTIVE en reposición', () => assert.deepStrictEqual(E(2, ['ACTIVE', 'PAUSED']), { customerStatus: 'ACTIVE', inReplacement: true }));
  await t('solo EXPIRED = EXPIRED', () => assert.strictEqual(E(3, ['EXPIRED']).customerStatus, 'EXPIRED'));
  await t('todo cerrado = INACTIVE', () => assert.strictEqual(E(3, []).customerStatus, 'INACTIVE'));

  console.log('Perfil 360 contra SQL (muestra de clientes con ventas)');
  const svc = new CustomersProfileService(prisma);
  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  const sample = await prisma.$queryRawUnsafe(`select c.id from customers c where c.company_id=$1 and exists(select 1 from streaming_sales s where s.customer_id=c.id) order by (select count(*) from streaming_sales s where s.customer_id=c.id) desc limit 25`, company);
  const prospecto = await prisma.$queryRawUnsafe(`select id from customers where company_id=$1 and not exists(select 1 from streaming_sales s where s.customer_id=customers.id) limit 1`, company);
  for (const { id } of [...sample, ...prospecto]) {
    await t(`cliente ${id} cuadra con SQL`, async () => {
      const p = await svc.getProfile(id, company, today);
      const [q] = await prisma.$queryRawUnsafe(`select count(*)::int n, coalesce(sum(sale_price),0)::float gastado, max(sale_date) ultima, count(*) filter (where status='ACTIVE')::int act, count(*) filter (where status='PAUSED')::int pau, count(*) filter (where status='EXPIRED')::int exp from streaming_sales where customer_id=$1`, id);
      assert.strictEqual(p.metrics.totalSales, q.n);
      assert.ok(Math.abs(p.metrics.totalSpent - q.gastado) < 0.011, 'gastado');
      assert.strictEqual(p.metrics.activeSales, q.act);
      assert.strictEqual(p.metrics.pausedSales, q.pau);
      assert.strictEqual(p.metrics.expiredSales, q.exp);
      assert.strictEqual(+new Date(p.metrics.lastPurchaseAt ?? 0), +new Date(q.ultima ?? 0));
      assert.strictEqual(p.liveSales.length, q.act + q.pau + q.exp);
      assert.ok(p.renewals.count <= Math.max(0, q.n - 1), 'renovaciones <= ventas-1');
    });
  }
  await t('cliente de otra empresa → 404', async () => {
    const [o] = await prisma.$queryRawUnsafe(`select id from customers where company_id<>$1 limit 1`, company);
    if (!o) return;
    await assert.rejects(() => svc.getProfile(o.id, company, today), /no encontrado/i);
  });


  console.log('Dinero (computeFinance)');
  const S = (precio, cred = 0, ref = false, st = 'ACTIVE', costo = 0) => ({ salePrice: precio, creditAmount: cred, creditRefunded: ref, status: st, costAtSale: costo });
  await t('sin ventas = todo en 0 y tasa null', () => { const f = computeFinance([], 0); assert.strictEqual(f.totalPurchased, 0); assert.strictEqual(f.refundRate, null); assert.strictEqual(f.estimatedTransferred, 0); });
  await t('ejemplo del dueño: transfirió $100, $20 devueltos por fallas', () => {
    // 5 ventas de $20; una se reembolsó a saldo ($20 devueltos, queda como saldo)
    const f = computeFinance([S(20), S(20), S(20), S(20), S(20, 20, true, 'CLOSED')], 20);
    assert.strictEqual(f.totalPurchased, 100); assert.strictEqual(f.totalRefunded, 20);
    assert.strictEqual(f.netConsumed, 80); assert.strictEqual(f.estimatedTransferred, 100); assert.strictEqual(f.refundRate, 0.2);
  });
  await t('pagó de más: transfirió $10, compró $5 → saldo $5', () => { const f = computeFinance([S(5)], 5); assert.strictEqual(f.estimatedTransferred, 10); assert.strictEqual(f.netConsumed, 5); });
  await t('crédito pendiente de ventas pausadas no cuenta como reembolsado', () => { const f = computeFinance([S(10, 4, false, 'PAUSED')], 0); assert.strictEqual(f.pendingCredit, 4); assert.strictEqual(f.totalRefunded, 0); assert.strictEqual(f.refundRateWithPending, 0.4); });
  await t('obsequio (precio 0) no suma ni da tasa', () => { const f = computeFinance([S(0)], 0); assert.strictEqual(f.totalPurchased, 0); assert.strictEqual(f.refundRate, null); });
  await t('margen = consumo neto − costo', () => { const f = computeFinance([S(10, 3, true, 'CLOSED', 4)], 3); assert.strictEqual(f.margin, 3); });

  console.log('Dinero del perfil contra SQL (clientes con reembolso o crédito pendiente)');
  const conDinero = await prisma.$queryRawUnsafe(`select distinct customer_id id from streaming_sales where company_id=$1 and coalesce(credit_amount,0)>0 limit 40`, company);
  const svc2 = new CustomersProfileService(prisma);
  for (const { id } of conDinero) {
    await t(`cliente ${id}: comprado/reembolsado/pendiente cuadran con SQL`, async () => {
      const p = await svc2.getProfile(id, company, new Date());
      const [q] = await prisma.$queryRawUnsafe(`select coalesce(sum(sale_price),0)::float comprado, coalesce(sum(credit_amount) filter (where credit_refunded),0)::float reembolsado, coalesce(sum(credit_amount) filter (where not credit_refunded and status<>'CLOSED'),0)::float pendiente from streaming_sales where customer_id=$1`, id);
      const m = p.metrics;
      assert.ok(Math.abs(m.totalPurchased - q.comprado) < 0.02, 'comprado'); assert.ok(Math.abs(m.totalRefunded - q.reembolsado) < 0.02, 'reembolsado');
      assert.ok(Math.abs(m.pendingCredit - q.pendiente) < 0.02, 'pendiente'); assert.ok(Math.abs(m.netConsumed - (q.comprado - q.reembolsado)) < 0.02, 'neto');
      assert.ok(m.estimatedTransferred >= m.totalPurchased - 0.01, 'transferido >= comprado');
    });
  }

  console.log('Búsqueda por teléfono');
  const cs = await prisma.$queryRawUnsafe(`select id, contact from customers where company_id=$1 and contact ~ '[0-9]{9}' order by id limit 15`, company);
  for (const c of cs) {
    await t(`cliente ${c.id} se encuentra por su teléfono en 3 formatos`, async () => {
      const k = phoneKey(c.contact);
      for (const f of [`0${k}`, `593${k}`, `+593${k}`]) {
        const r = await svc.findByPhone(company, f);
        assert.ok(r, `no encontró ${f.slice(0, 5)}…`);
      }
    });
  }
  await t('teléfono inexistente → null', async () => assert.strictEqual(await svc.findByPhone(company, '0900000000'), null));
  await t('teléfono basura → null', async () => assert.strictEqual(await svc.findByPhone(company, 'abc'), null));

  console.log(`\n${ok} correctas, ${fail} fallidas`);
  await prisma.$disconnect();
  process.exit(fail ? 1 : 0);
})();
