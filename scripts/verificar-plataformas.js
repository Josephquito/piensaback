#!/usr/bin/env node
/**
 * Verifica el CRUD de plataformas (DTO + servicio) contra la base de DESARROLLO.
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/verificar-plataformas.js [companyId=2]
 * Crea plataformas "ZZ-VERIF-…" y las borra al final. Se niega a correr contra producción.
 */
const HOSTS_PRODUCCION = ['ep-frosty-recipe-akq3ulek'];
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL (usa . ./.env.dev)'); process.exit(2); }
if (HOSTS_PRODUCCION.some((h) => process.env.DATABASE_URL.includes(h))) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
require('reflect-metadata');
const { PrismaClient } = require('@prisma/client');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');
const { StreamingPlatformsService } = require('../dist/src/streaming-platforms/streaming-platforms.service');
const { CreateStreamingPlatformDto } = require('../dist/src/streaming-platforms/dto/create-streaming-platform.dto');
const { UpdateStreamingPlatformDto } = require('../dist/src/streaming-platforms/dto/update-streaming-platform.dto');
const { normalizePlatformName } = require('../dist/src/streaming-platforms/platform-name.util');

const company = Number(process.argv[2] ?? 2);
const otra = company === 2 ? 1 : 2;
const prisma = new PrismaClient();
const svc = new StreamingPlatformsService(prisma);
const admin = { id: 1, role: 'ADMIN' }, empleado = { id: 2, role: 'EMPLOYEE' };
let ok = 0, fail = 0;
const t = (nombre, cond, extra = '') => { if (cond) ok++; else { fail++; console.log('  ✗', nombre, extra); } };
const rechaza = async (nombre, fn, estado, texto) => {
  try { await fn(); t(nombre, false, '(no lanzó error)'); }
  catch (e) { t(nombre, e.status === estado && (!texto || String(e.message).includes(texto)), `(status ${e.status}: ${e.message})`); }
};
const dto = async (Cls, body) => { const o = plainToInstance(Cls, body); const errs = await validate(o, { whitelist: true, forbidNonWhitelisted: true }); return { o, errs }; };
const marca = `ZZ-VERIF-${Date.now()}`;
const creadas = [];

(async () => {
  console.log('— Normalización del nombre');
  t('título con tilde/ñ', normalizePlatformName('  música   y ñandú ') === 'Música Y Ñandú');
  t('no rompe tras la ñ', normalizePlatformName('PAÑALES') === 'Pañales');
  t('guion y +', normalizePlatformName('disney+ hotstar-premium') === 'Disney+ Hotstar-Premium');
  t('inglés simple', normalizePlatformName('netflix') === 'Netflix');

  console.log('— DTO (validación)');
  t('solo espacios → rechazado', (await dto(CreateStreamingPlatformDto, { name: '     ' })).errs.length > 0);
  t('1 letra → rechazado', (await dto(CreateStreamingPlatformDto, { name: ' a ' })).errs.length > 0);
  t('61 caracteres → rechazado', (await dto(CreateStreamingPlatformDto, { name: 'a'.repeat(61) })).errs.length > 0);
  t('sin nombre → rechazado', (await dto(CreateStreamingPlatformDto, {})).errs.length > 0);
  t('campo extra → rechazado', (await dto(CreateStreamingPlatformDto, { name: 'Ok', companyId: 9 })).errs.length > 0);
  t('nombre válido se normaliza', (await dto(CreateStreamingPlatformDto, { name: '  hbo  max ' })).o.name === 'Hbo Max');
  t('update vacío válido (lo frena el servicio)', (await dto(UpdateStreamingPlatformDto, {})).errs.length === 0);
  t('update solo espacios → rechazado', (await dto(UpdateStreamingPlatformDto, { name: '  ' })).errs.length > 0);

  console.log('— Crear / listar / detalle');
  const p = await svc.create({ name: marca.toLowerCase() }, company, admin); creadas.push(p.id);
  t('crear normaliza', p.name === normalizePlatformName(marca));
  t('crear activa por defecto', p.active === true);
  t('fechas presentes', p.createdAt instanceof Date && p.updatedAt instanceof Date);
  await rechaza('nombre repetido (otro formato) → 400', () => svc.create({ name: `  ${marca}  ` }, company, admin), 400, 'Ya existe');
  const mismaOtraEmpresa = await svc.create({ name: marca }, otra, admin); creadas.push(mismaOtraEmpresa.id);
  t('mismo nombre en otra empresa se permite', mismaOtraEmpresa.id !== p.id);
  await rechaza('EMPLOYEE no crea → 403', () => svc.create({ name: marca + 'x' }, company, empleado), 403);

  const lista = await svc.findAll(company);
  t('listar incluye la nueva', lista.some((x) => x.id === p.id));
  t('listar solo de su empresa', !lista.some((x) => x.id === mismaOtraEmpresa.id));
  t('listar ordenado por nombre', lista.every((x, i) => i === 0 || lista[i - 1].name <= x.name || lista[i - 1].name.localeCompare(x.name) <= 0));
  t('listar trae _count.accounts', lista.every((x) => typeof x._count.accounts === 'number'));
  const reales = await prisma.$queryRaw`select platform_id as id, count(*)::int n from streaming_accounts where company_id=${company} and status <> 'DELETED' group by platform_id`;
  const mapa = new Map(reales.map((r) => [r.id, r.n]));
  t('cuentas vigentes = SQL (sin eliminadas), todas las plataformas', lista.every((x) => x._count.accounts === (mapa.get(x.id) ?? 0)));
  const d = await svc.findOne(p.id, company);
  t('detalle con conteos', d._count.accounts === 0 && d._count.streamingSales === 0 && d.name === p.name);
  await rechaza('detalle de otra empresa → 404', () => svc.findOne(mismaOtraEmpresa.id, company), 404);
  await rechaza('detalle inexistente → 404', () => svc.findOne(999999999, company), 404);

  console.log('— Editar');
  const e1 = await svc.update(p.id, { active: false }, company, admin);
  t('desactivar', e1.active === false && e1.name === p.name);
  t('updated_at avanza', e1.updatedAt >= p.updatedAt);
  const e2 = await svc.update(p.id, { name: 'zz verif renombrada', active: true }, company, admin);
  t('renombrar y reactivar', e2.name === 'Zz Verif Renombrada' && e2.active === true);
  const extra = await svc.create({ name: marca + ' dos' }, company, admin); creadas.push(extra.id);
  await rechaza('renombrar a uno existente → 400', () => svc.update(extra.id, { name: 'zz verif renombrada' }, company, admin), 400, 'Ya existe');
  await rechaza('update sin campos → 400', () => svc.update(p.id, {}, company, admin), 400, 'No hay campos');
  await rechaza('update de otra empresa → 404', () => svc.update(mismaOtraEmpresa.id, { active: false }, company, admin), 404);
  await rechaza('update inexistente → 404', () => svc.update(999999999, { active: false }, company, admin), 404);
  await rechaza('EMPLOYEE no edita → 403', () => svc.update(p.id, { active: false }, company, empleado), 403);
  const intacta = await prisma.streamingPlatform.findUnique({ where: { id: mismaOtraEmpresa.id } });
  t('la de la otra empresa quedó intacta', intacta.active === true && intacta.name === normalizePlatformName(marca));

  console.log('— Eliminar');
  const conCuentas = (await prisma.$queryRaw`select p.id from streaming_platforms p where p.company_id=${company} and exists(select 1 from streaming_accounts a where a.platform_id=p.id) limit 1`)[0];
  if (conCuentas) {
    await rechaza('con cuentas no se elimina → 400 y mensaje claro', () => svc.remove(conCuentas.id, company, admin), 400, 'Desactívala');
    t('la plataforma con cuentas sigue ahí', !!(await prisma.streamingPlatform.findUnique({ where: { id: conCuentas.id } })));
  } else console.log('  (sin plataformas con cuentas en esta base: prueba omitida)');
  await rechaza('EMPLOYEE no elimina → 403', () => svc.remove(p.id, company, empleado), 403);
  await rechaza('eliminar de otra empresa → 404', () => svc.remove(mismaOtraEmpresa.id, company, admin), 404);
  const etiqueta = await prisma.profileLabel.create({ data: { companyId: company, platformId: p.id, name: 'zz', color: '#000' } });
  const r = await svc.remove(p.id, company, admin);
  t('eliminar devuelve ok', r.ok === true && r.deletedId === p.id);
  t('se borró la plataforma', !(await prisma.streamingPlatform.findUnique({ where: { id: p.id } })));
  t('sus etiquetas se borran con ella (cascada)', !(await prisma.profileLabel.findUnique({ where: { id: etiqueta.id } })));
  await rechaza('eliminar de nuevo → 404', () => svc.remove(p.id, company, admin), 404);
  creadas.splice(creadas.indexOf(p.id), 1);
})().catch((e) => { fail++; console.log('ERROR INESPERADO', e); }).finally(async () => {
  for (const id of creadas) await prisma.streamingPlatform.delete({ where: { id } }).catch(() => {});
  const restos = await prisma.streamingPlatform.count({ where: { name: { startsWith: 'Zz Verif' } } }) + await prisma.streamingPlatform.count({ where: { name: { startsWith: 'ZZ-VERIF' } } }) + await prisma.streamingPlatform.count({ where: { name: { startsWith: 'Zz-Verif' } } });
  console.log(`\n${ok} correctas, ${fail} con fallo | restos de prueba: ${restos}`);
  await prisma.$disconnect(); process.exit(fail ? 1 : 0);
});
