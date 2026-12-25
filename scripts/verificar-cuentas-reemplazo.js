#!/usr/bin/env node
/**
 * Verifica el REEMPLAZO DE CREDENCIALES (`StreamingAccountReplacementService`): cambia correo/clave de la
 * misma cuenta y deja constancia (`account_replacement_history`), sin tocar fechas, costo, perfiles ni kardex.
 * Los reemplazos "con costo" y "desde inventario" ya no existen.
 * Base de DESARROLLO; plataforma aislada ("ZZ-VERIF-REEMPLAZO") que se borra al final.
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/verificar-cuentas-reemplazo.js [companyId=2]
 */
const HOSTS_PRODUCCION = ['ep-frosty-recipe-akq3ulek'];
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL (usa . ./.env.dev)'); process.exit(2); }
if (HOSTS_PRODUCCION.some((h) => process.env.DATABASE_URL.includes(h))) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
require('reflect-metadata');
const { PrismaClient } = require('@prisma/client');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');
const { KardexService } = require('../dist/src/kardex/kardex.service');
const { StreamingAccountsService, DUPLICATE_ACCOUNT_MSG } = require('../dist/src/streaming-account/streaming-accounts.service');
const { StreamingAccountUpdateService } = require('../dist/src/streaming-account/streaming-account-update.service');
const { StreamingAccountRenewalService } = require('../dist/src/streaming-account/streaming-account-renewal.service');
const { StreamingAccountReplacementService } = require('../dist/src/streaming-account/streaming-account-replacement.service');
const { StreamingAccountsController } = require('../dist/src/streaming-account/streaming-account.controller');
const { ReplaceCredentialsDto } = require('../dist/src/streaming-account/dto/replace-credentials.dto');

const company = Number(process.argv[2] ?? 2);
const prisma = new PrismaClient();
const kardexSvc = new KardexService(prisma);
const svc = new StreamingAccountsService(prisma, kardexSvc);
const upd = new StreamingAccountUpdateService(prisma, kardexSvc, svc);
const ren = new StreamingAccountRenewalService(prisma, kardexSvc, svc);
const rep = new StreamingAccountReplacementService(prisma, svc);
let ok = 0, fail = 0;
const t = (n, c, x = '') => { if (c) ok++; else { fail++; console.log('  ✗', n, x); } };
const rechaza = async (n, fn, st, txt) => { try { await fn(); t(n, false, '(no lanzó)'); } catch (e) { t(n, e.status === st && (!txt || String(e.message).includes(txt)), `(status ${e.status}: ${e.message})`); } };
const iso = (d) => d.toISOString().slice(0, 10);
const HOY = new Date(iso(new Date()) + 'T00:00:00Z');
let seq = 0, PLAT, USER, SUP;
const mail = (p = 'a') => `zz-rep-${p}-${Date.now()}-${seq++}@x.com`;
const nueva = (o = {}) => svc.create({ platformId: PLAT, supplierId: SUP, email: mail(), password: 'clave0', profilesTotal: 4, purchaseDate: iso(HOY), periodMonths: 1, totalCost: '12', ...o }, company, HOY);
const dtoCheck = async (body) => validate(plainToInstance(ReplaceCredentialsDto, body), { whitelist: true, forbidNonWhitelisted: true });
const stock = async () => { const [i] = await prisma.$queryRawUnsafe(`select stock from cost_items where platform_id=$1`, PLAT); return i ? i.stock : 0; };
const nMov = async () => (await prisma.$queryRawUnsafe(`select count(*)::int n from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT))[0].n;
const fila = async (id) => (await prisma.$queryRawUnsafe(`select email, password, to_char(purchase_date,'YYYY-MM-DD') p, to_char(cutoff_date,'YYYY-MM-DD') c, duration_days d, total_cost::text cost, status::text s, supplier_id sup, profiles_total n, updated_at from streaming_accounts where id=$1`, id))[0];
const hist = (id) => prisma.$queryRawUnsafe(`select replacement_type::text tipo, old_email, old_password, old_cost::text oc, to_char(old_cutoff_date,'YYYY-MM-DD') ocut, note, replaced_by_user_id u from account_replacement_history where account_id=$1 order by id`, id);
const perfiles = (id) => prisma.$queryRawUnsafe(`select status::text s from account_profiles where account_id=$1 order by profile_no`, id).then((r) => r.map((x) => x.s));

(async () => {
  console.log('— Solo existe el reemplazo de credenciales');
  t('el servicio ya no tiene reemplazo pagado ni desde inventario', typeof rep.replacePaid === 'undefined' && typeof rep.replaceFromInventory === 'undefined' && typeof rep.replaceCredentials === 'function');
  t('el controlador ya no los expone', typeof StreamingAccountsController.prototype.replacePaid === 'undefined' && typeof StreamingAccountsController.prototype.replaceFromInventory === 'undefined' && typeof StreamingAccountsController.prototype.replaceCredentials === 'function');

  console.log('— DTO');
  t('válido: correo + clave', (await dtoCheck({ email: 'a@b.com', password: 'x' })).length === 0);
  t('válido: con motivo', (await dtoCheck({ email: 'a@b.com', password: 'x', note: 'cayó' })).length === 0);
  t('sin clave → rechazado', (await dtoCheck({ email: 'a@b.com' })).length > 0);
  t('sin correo → rechazado', (await dtoCheck({ password: 'x' })).length > 0);
  for (const c of ['totalCost', 'cutoffDate', 'purchaseDate', 'durationDays', 'replacementAccountId']) t(`rechaza ${c} (ya no existe ese tipo de reemplazo)`, (await dtoCheck({ email: 'a@b.com', password: 'x', [c]: 1 })).length > 0);

  PLAT = (await prisma.streamingPlatform.create({ data: { companyId: company, name: 'ZZ-VERIF-REEMPLAZO' } })).id;
  SUP = (await prisma.supplier.create({ data: { companyId: company, name: 'ZZ-VERIF-REEMPLAZO prov', contact: 'zz-rep-' + Date.now() } })).id;
  USER = (await prisma.user.findFirst({ select: { id: true, nombre: true } }));
  const [otraEmp] = await prisma.$queryRawUnsafe(`select id from companies where id<>$1 limit 1`, company);

  console.log('— Reemplazar credenciales');
  const a = await nueva({ email: 'zz-rep-base@x.com' });
  await ren.renew(a.id, { periodMonths: 1, totalCost: '15' }, company, HOY, undefined).catch(() => {});
  const f0 = await fila(a.id), p0 = await perfiles(a.id), k0 = await stock(), m0 = await nMov();
  const nuevoMail = mail('nuevo');
  const r = await rep.replaceCredentials(a.id, { email: `  ${nuevoMail}  `, password: 'clave1', note: ' cuenta caída ' }, company, USER.id);
  const f1 = await fila(a.id);
  t('cambia correo (sin espacios) y clave', f1.email === nuevoMail && f1.password === 'clave1', JSON.stringify(f1));
  t('devuelve la cuenta con su forma de lista', r.id === a.id && r.email === nuevoMail && r.platform.name === 'ZZ-VERIF-REEMPLAZO' && r.profiles.length === 4);
  t('NO toca fecha de compra, corte, días, costo, estado, proveedor ni perfiles', ['p', 'c', 'd', 'cost', 's', 'sup', 'n'].every((k) => f0[k] === f1[k]) && JSON.stringify(p0) === JSON.stringify(await perfiles(a.id)));
  t('NO toca el kardex', (await stock()) === k0 && (await nMov()) === m0);
  t('NO crea renovaciones ni compras', (await prisma.accountRenewal.count({ where: { accountId: a.id } })) === 1);
  const h = await hist(a.id);
  t('deja constancia: tipo, credenciales anteriores, motivo y quién', h.length === 1 && h[0].tipo === 'CREDENTIALS' && h[0].old_email === f0.email && h[0].old_password === 'clave0' && h[0].note === 'cuenta caída' && h[0].u === USER.id, JSON.stringify(h));
  t('guarda el corte y el costo de ese momento', h[0].ocut === f0.c && Number(h[0].oc) === Number(f0.cost));

  console.log('— Editar NO es reemplazar');
  await upd.update(a.id, { email: mail('editado'), password: 'clave-editada' }, company, HOY);
  t('editar correo/clave no genera registro de reemplazo', (await hist(a.id)).length === 1);

  console.log('— Varios cambios seguidos y su lectura');
  await rep.replaceCredentials(a.id, { email: mail('v3'), password: 'clave3' }, company, undefined);
  const lista = await rep.credentialChanges(a.id, company);
  t('2 registros, el más reciente primero', lista.length === 2 && lista[0].replacedAt >= lista[1].replacedAt);
  t('el 2º registro guarda lo que dejó la edición (encadenado)', lista[0].oldPassword === 'clave-editada' && lista[1].oldPassword === 'clave0');
  t('sin usuario se acepta (queda vacío) y con usuario trae su nombre', lista[0].replacedByUser === null && lista[1].replacedByUser?.nombre === USER.nombre);
  t('cuenta sin cambios → lista vacía', (await rep.credentialChanges((await nueva()).id, company)).length === 0);

  console.log('— Validaciones');
  const b = await nueva();
  const fb = await fila(b.id);
  await rechaza('mismas credenciales → 400', () => rep.replaceCredentials(b.id, { email: fb.email, password: fb.password }, company, USER.id), 400, 'iguales');
  t('…y no deja registro', (await hist(b.id)).length === 0);
  await rep.replaceCredentials(b.id, { email: fb.email, password: 'otra' }, company, USER.id);
  t('solo cambiar la clave está permitido y queda el correo y la clave nueva', (await fila(b.id)).password === 'otra' && (await hist(b.id)).length === 1);
  await rechaza('correo muy corto → 400', () => rep.replaceCredentials(b.id, { email: ' a ', password: 'x' }, company, USER.id), 400);
  await rechaza('cuenta inexistente → 404', () => rep.replaceCredentials(99999999, { email: mail(), password: 'x' }, company, USER.id), 404);
  if (otraEmp) {
    await rechaza('cuenta de otra empresa → 404', () => rep.replaceCredentials(b.id, { email: mail(), password: 'x' }, otraEmp.id, USER.id), 404);
    await rechaza('leer cambios de otra empresa → 404', () => rep.credentialChanges(b.id, otraEmp.id), 404);
  }
  await rechaza('leer cambios de cuenta inexistente → 404', () => rep.credentialChanges(99999999, company), 404);

  console.log('— Correo repetido');
  const c1 = await nueva(), c2 = await nueva();
  await rechaza('correo de otra cuenta de la misma plataforma → 400', () => rep.replaceCredentials(c2.id, { email: (c1.email), password: 'x' }, company, USER.id), 400, DUPLICATE_ACCOUNT_MSG.slice(0, 15));
  t('…no cambió nada ni dejó registro', (await fila(c2.id)).email === c2.email && (await hist(c2.id)).length === 0);
  const eliminada = await nueva();
  await prisma.$executeRawUnsafe(`update streaming_accounts set status='DELETED' where id=$1`, eliminada.id);
  await rechaza('cuenta eliminada → 400', () => rep.replaceCredentials(eliminada.id, { email: mail(), password: 'x' }, company, USER.id), 400, 'eliminada');
  await rep.replaceCredentials(c2.id, { email: eliminada.email, password: 'x' }, company, USER.id);
  t('el correo de una cuenta ELIMINADA se puede reutilizar (se le libera el nombre)', (await fila(c2.id)).email === eliminada.email && (await fila(eliminada.id)).email.startsWith('__deleted_'));

  console.log('— Concurrencia');
  const d = await nueva();
  const em0 = d.email;
  const res = await Promise.allSettled([1, 2, 3].map((i) => rep.replaceCredentials(d.id, { email: mail('c' + i), password: 'cl' + i }, company, USER.id)));
  const hc = await hist(d.id);
  t('3 cambios simultáneos: todos pasan y quedan 3 registros', res.every((x) => x.status === 'fulfilled') && hc.length === 3, JSON.stringify(res.map((x) => x.status)));
  t('encadenados: cada anterior es distinto y el primero es el original', new Set(hc.map((x) => x.old_email)).size === 3 && hc.some((x) => x.old_email === em0));

  console.log('— Rapidez');
  const e = await nueva();
  const t0 = Date.now();
  await rep.replaceCredentials(e.id, { email: mail('rapido'), password: 'x' }, company, USER.id);
  const ms = Date.now() - t0;
  console.log(`  (un reemplazo: ${ms} ms)`);
  t('un reemplazo < 2,5 s', ms < 2500);
})().catch((e) => { fail++; console.log('ERROR INESPERADO', e); }).finally(async () => {
  try {
    if (PLAT) {
      await prisma.$executeRawUnsafe(`delete from account_replacement_history where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from streaming_sales where platform_id=$1`, PLAT);
      await prisma.$executeRawUnsafe(`delete from kardex_movements where item_id in (select id from cost_items where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from cost_items where platform_id=$1`, PLAT);
      await prisma.$executeRawUnsafe(`delete from account_renewals where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from account_reactivation_history where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from account_profiles where account_id in (select id from streaming_accounts where platform_id=$1)`, PLAT);
      await prisma.$executeRawUnsafe(`delete from streaming_accounts where platform_id=$1`, PLAT);
      await prisma.streamingPlatform.delete({ where: { id: PLAT } });
    }
    await prisma.supplier.deleteMany({ where: { name: { startsWith: 'ZZ-VERIF-REEMPLAZO' } } });
  } catch (e) { console.log('Limpieza con problemas:', e.message); }
  const restos = await prisma.streamingPlatform.count({ where: { name: 'ZZ-VERIF-REEMPLAZO' } });
  console.log(`\n${ok} correctas, ${fail} con fallo | restos de prueba: ${restos}`);
  await prisma.$disconnect(); process.exit(fail ? 1 : 0);
});
