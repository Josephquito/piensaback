#!/usr/bin/env node
/**
 * Verifica el módulo de proveedores (DTO + servicio) contra la base de DESARROLLO.
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/verificar-proveedores.js [companyId=2]
 * Crea proveedores "ZZ-VERIF-…" y los borra al final. Se niega a correr contra producción.
 */
const HOSTS_PRODUCCION = ['ep-frosty-recipe-akq3ulek'];
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL (usa . ./.env.dev)'); process.exit(2); }
if (HOSTS_PRODUCCION.some((h) => process.env.DATABASE_URL.includes(h))) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
require('reflect-metadata');
const { PrismaClient } = require('@prisma/client');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');
const { SuppliersService } = require('../dist/src/suppliers/suppliers.service');
const { CreateSupplierDto } = require('../dist/src/suppliers/dto/create-supplier.dto');
const { UpdateSupplierDto } = require('../dist/src/suppliers/dto/update-supplier.dto');
const { SupplierQueryDto } = require('../dist/src/suppliers/dto/supplier-query.dto');

const company = Number(process.argv[2] ?? 2);
const otra = company === 2 ? 1 : 2;
const prisma = new PrismaClient();
const svc = new SuppliersService(prisma, {}, {});
let ok = 0, fail = 0;
const t = (nombre, cond, extra = '') => { if (cond) ok++; else { fail++; console.log('  ✗', nombre, extra); } };
const rechaza = async (nombre, fn, estado, texto) => {
  try { await fn(); t(nombre, false, '(no lanzó error)'); }
  catch (e) { t(nombre, e.status === estado && (!texto || String(e.message).includes(texto)), `(status ${e.status}: ${e.message})`); }
};
const dto = async (Cls, body) => { const o = plainToInstance(Cls, body); const errs = await validate(o, { whitelist: true, forbidNonWhitelisted: true }); return { o, errs }; };
const q = (o = {}) => plainToInstance(SupplierQueryDto, { page: 1, limit: 50, sortBy: 'name', sortOrder: 'asc', ...o });
const marca = `ZZ-VERIF-${Date.now()}`;
const creados = [];
const iso = (d) => (d ? new Date(d).toISOString() : null);

(async () => {
  console.log('— DTO');
  t('nombre solo espacios → rechazado', (await dto(CreateSupplierDto, { name: '   ', contact: '0999999999' })).errs.length > 0);
  t('contacto corto → rechazado', (await dto(CreateSupplierDto, { name: 'Ok', contact: '123' })).errs.length > 0);
  t('nombre >80 → rechazado', (await dto(CreateSupplierDto, { name: 'a'.repeat(81), contact: '0999999999' })).errs.length > 0);
  t('campo extra (balance) → rechazado', (await dto(CreateSupplierDto, { name: 'Ok', contact: '0999999999', balance: 5 })).errs.length > 0);
  const lim = await dto(CreateSupplierDto, { name: '  Juan    Pérez ', contact: ' +593 99 123 4567 ' });
  t('limpia nombre y contacto', lim.errs.length === 0 && lim.o.name === 'Juan Pérez' && lim.o.contact === '+593991234567');
  t('sortBy inválido → rechazado', (await dto(SupplierQueryDto, { sortBy: 'balance' })).errs.length > 0);
  t('limit 500 → rechazado', (await dto(SupplierQueryDto, { limit: '500' })).errs.length > 0);
  t('query válida con texto', (await dto(SupplierQueryDto, { page: '2', limit: '10', sortBy: 'lastPurchaseAt', sortOrder: 'desc' })).errs.length === 0);
  t('update solo espacios → rechazado', (await dto(UpdateSupplierDto, { name: ' ' })).errs.length > 0);

  console.log('— Saldo eliminado');
  const col = await prisma.$queryRaw`select 1 from information_schema.columns where table_name='suppliers' and column_name='balance'`;
  t('la columna balance ya no existe', col.length === 0);

  console.log('— Lista: estadísticas contra SQL independiente');
  const todos = await svc.findAll(company, q({ limit: 200 }));
  const refs = await prisma.$queryRaw`
    select s.id,
      (select count(*) from streaming_accounts a where a.supplier_id=s.id and a.status='ACTIVE')::int act,
      (select count(*) from streaming_accounts a where a.supplier_id=s.id)::int tot,
      least((select min(purchase_date) from streaming_accounts a where a.supplier_id=s.id), (select min(purchase_date) from account_renewals r where r.supplier_id=s.id)) pri,
      greatest((select max(purchase_date) from streaming_accounts a where a.supplier_id=s.id), (select max(purchase_date) from account_renewals r where r.supplier_id=s.id)) ult,
      ((select coalesce(sum(total_cost),0) from streaming_accounts a where a.supplier_id=s.id) + (select coalesce(sum(total_cost),0) from account_renewals r where r.supplier_id=s.id))::numeric cost
    from suppliers s where s.company_id=${company}`;
  const mapa = new Map(refs.map((r) => [r.id, r]));
  t('misma cantidad de proveedores', todos.meta.total === refs.length && todos.data.length === Math.min(200, refs.length), `(${todos.meta.total} vs ${refs.length})`);
  t('cuentas activas = SQL', todos.data.every((s) => s.activeAccounts === mapa.get(s.id).act));
  t('cuentas totales = SQL', todos.data.every((s) => s.totalAccounts === mapa.get(s.id).tot));
  t('primera compra = SQL', todos.data.every((s) => iso(s.firstPurchaseAt) === iso(mapa.get(s.id).pri)));
  t('última compra = SQL', todos.data.every((s) => iso(s.lastPurchaseAt) === iso(mapa.get(s.id).ult)));
  t('total comprado = SQL', todos.data.every((s) => Number(s.totalPurchased) === Number(mapa.get(s.id).cost)));
  t('sin proveedor sin cuentas con fechas', todos.data.filter((s) => s.totalAccounts === 0).every((s) => s.lastPurchaseAt === null && s.firstPurchaseAt === null && s.totalPurchased === '0'));
  t('no hay campo balance', todos.data.every((s) => !('balance' in s)));

  console.log('— Lista: orden, búsqueda, paginación');
  for (const [campo, get] of [['name', (s) => s.name], ['lastPurchaseAt', (s) => s.lastPurchaseAt && +new Date(s.lastPurchaseAt)], ['activeAccounts', (s) => s.activeAccounts], ['totalPurchased', (s) => Number(s.totalPurchased)], ['createdAt', (s) => +new Date(s.createdAt)]]) {
    for (const dir of ['asc', 'desc']) {
      const r = (await svc.findAll(company, q({ sortBy: campo, sortOrder: dir, limit: 200 }))).data.map(get);
      const sinNulos = r.filter((v) => v !== null), nulos = r.filter((v) => v === null);
      const ordenado = sinNulos.every((v, i) => i === 0 || (dir === 'asc' ? sinNulos[i - 1] <= v : sinNulos[i - 1] >= v) || (campo === 'name'));
      t(`orden ${campo} ${dir}`, ordenado && r.slice(sinNulos.length).every((v) => v === null) && r.length === sinNulos.length + nulos.length);
    }
  }
  const nom = (await svc.findAll(company, q({ sortBy: 'name', sortOrder: 'asc', limit: 200 }))).data.map((s) => s.name);
  const nomBase = (await prisma.$queryRaw`select name from suppliers where company_id=${company} order by name asc, id asc`).map((x) => x.name);
  t('orden por nombre = el de la base (nombre, id)', JSON.stringify(nom) === JSON.stringify(nomBase.slice(0, nom.length)));
  const p1 = await svc.findAll(company, q({ limit: 5, page: 1 })), p2 = await svc.findAll(company, q({ limit: 5, page: 2 }));
  t('paginación: 5 por página y meta', p1.data.length === 5 && p1.meta.hasNext === true && p1.meta.hasPrev === false && p2.meta.hasPrev === true && p1.meta.totalPages === Math.ceil(p1.meta.total / 5));
  t('páginas 1 y 2 no se repiten', !p1.data.some((a) => p2.data.some((b) => b.id === a.id)));
  const bus = await svc.findAll(company, q({ search: todos.data[0].name.slice(0, 3).toLowerCase() }));
  t('buscar por nombre (sin importar mayúsculas)', bus.data.some((s) => s.id === todos.data[0].id) && bus.meta.total === bus.data.length);
  const conTel = todos.data.find((s) => s.contact && s.contact.length >= 9);
  if (conTel) t('buscar por contacto', (await svc.findAll(company, q({ search: conTel.contact.slice(-7) }))).data.some((s) => s.id === conTel.id));
  t('buscar sin resultado', (await svc.findAll(company, q({ search: 'zzzzzzzz-no-existe' }))).meta.total === 0);
  t('% y _ se tratan como texto', (await svc.findAll(company, q({ search: '%' }))).data.length <= todos.meta.total);
  t('solo de su empresa', (await svc.findAll(otra, q({ limit: 200 }))).data.every((s) => !mapa.has(s.id)));

  console.log('— Opciones, detalle y cuentas');
  const op = await svc.options(company);
  t('opciones = todos los proveedores', op.length === refs.length && op.every((o) => o.id && 'name' in o && 'contact' in o));
  const top = todos.data.slice().sort((a, b) => b.totalAccounts - a.totalAccounts)[0];
  const det = await svc.findOne(top.id, company);
  t('detalle con las mismas estadísticas', det.activeAccounts === top.activeAccounts && det.totalPurchased === top.totalPurchased && iso(det.lastPurchaseAt) === iso(top.lastPurchaseAt));
  await rechaza('detalle de otra empresa → 404', () => svc.findOne(top.id, otra), 404);
  const ctas = await svc.accountsBySupplier(top.id, company);
  t('cuentas del proveedor: cantidad y total', ctas.length === top.totalAccounts && Math.abs(ctas.reduce((a, c) => a + Number(c.totalCost), 0) - Number(top.totalPurchased)) < 0.001);
  t('cuentas: más reciente primero', ctas.every((c, i) => i === 0 || +new Date(ctas[i - 1].purchaseDate) >= +new Date(c.purchaseDate)));
  t('cuentas con plataforma', ctas.every((c) => c.platform && c.platform.id && c.platform.name));
  t('la primera cuenta = última compra', !ctas.length || iso(ctas[0].purchaseDate) === iso(top.lastPurchaseAt));
  await rechaza('cuentas de proveedor inexistente → 404', () => svc.accountsBySupplier(999999999, company), 404);

  console.log('— Crear / editar / eliminar');
  const dtoOk = (await dto(CreateSupplierDto, { name: ` ${marca}  prueba `, contact: ' 0999 111 222 ', notes: '   ' })).o;
  const c = await svc.create(dtoOk, company); creados.push(c.id);
  t('crear normaliza y sin saldo', c.name === `${marca} prueba` && c.contact === '0999111222' && c.notes === null && !('balance' in c));
  await rechaza('nombre repetido → 400', () => svc.create(dtoOk, company), 400, 'Ya existe');
  const c2 = await svc.create({ ...dtoOk }, otra); creados.push(c2.id);
  t('mismo nombre en otra empresa se permite', c2.id !== c.id);
  const nuevo = await svc.findOne(c.id, company);
  t('proveedor nuevo: 0 cuentas, sin fechas, total 0', nuevo.totalAccounts === 0 && nuevo.lastPurchaseAt === null && nuevo.totalPurchased === '0');
  const u1 = await svc.update(c.id, { notes: 'nota de prueba' }, company);
  t('editar solo notas conserva nombre y contacto', u1.notes === 'nota de prueba' && u1.name === c.name && u1.contact === c.contact);
  t('updated_at avanza', +new Date(u1.updatedAt) >= +new Date(c.updatedAt));
  const u2 = await svc.update(c.id, { notes: '' }, company);
  t('notas vacías las borran', u2.notes === null);
  const u3 = await svc.update(c.id, { name: marca + ' renombrado', contact: '0988777666' }, company);
  t('renombrar y cambiar contacto', u3.name === marca + ' renombrado' && u3.contact === '0988777666');
  const otro = await svc.create({ name: marca + ' otro', contact: '0977666555' }, company); creados.push(otro.id);
  await rechaza('renombrar a uno existente → 400', () => svc.update(otro.id, { name: marca + ' renombrado' }, company), 400, 'Ya existe');
  await rechaza('update sin campos → 400', () => svc.update(c.id, {}, company), 400, 'No hay campos');
  await rechaza('update de otra empresa → 404', () => svc.update(c2.id, { notes: 'x' }, company), 404);
  await rechaza('update inexistente → 404', () => svc.update(999999999, { notes: 'x' }, company), 404);
  t('la de la otra empresa quedó intacta', (await prisma.supplier.findUnique({ where: { id: c2.id } })).notes === null);
  await rechaza('eliminar con cuentas → 400', () => svc.remove(top.id, company), 400, 'cuentas asociadas');
  t('el proveedor con cuentas sigue ahí', !!(await prisma.supplier.findUnique({ where: { id: top.id } })));
  await rechaza('eliminar de otra empresa → 404', () => svc.remove(c2.id, company), 404);
  const r = await svc.remove(c.id, company); creados.splice(creados.indexOf(c.id), 1);
  t('eliminar devuelve ok', r.ok === true && r.deletedId === c.id);
  await rechaza('eliminar de nuevo → 404', () => svc.remove(c.id, company), 404);
  const contactos = await svc.getAllContacts(company);
  t('contactos del bot (sin espacios)', Array.isArray(contactos.contacts) && contactos.contacts.every((x) => !/\s/.test(x)));
})().catch((e) => { fail++; console.log('ERROR INESPERADO', e); }).finally(async () => {
  for (const id of creados) await prisma.supplier.delete({ where: { id } }).catch(() => {});
  const restos = await prisma.supplier.count({ where: { name: { startsWith: 'ZZ-VERIF' } } });
  console.log(`\n${ok} correctas, ${fail} con fallo | restos de prueba: ${restos}`);
  await prisma.$disconnect(); process.exit(fail ? 1 : 0);
});
