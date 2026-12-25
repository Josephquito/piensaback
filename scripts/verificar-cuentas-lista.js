#!/usr/bin/env node
/**
 * Verifica la lista paginada de cuentas (`findPage`) comparándola contra la lista vieja completa
 * (`findAll`) con la MISMA lógica de filtros que tenía el navegador. Solo lectura.
 *   set -a; . ./.env.dev; set +a; npx nest build && node scripts/verificar-cuentas-lista.js [companyId=2]
 */
const HOSTS_PRODUCCION = ['ep-frosty-recipe-akq3ulek'];
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL (usa . ./.env.dev)'); process.exit(2); }
if (HOSTS_PRODUCCION.some((h) => process.env.DATABASE_URL.includes(h))) { console.error('ABORTADO: apunta a producción'); process.exit(3); }
require('reflect-metadata');
const { PrismaClient } = require('@prisma/client');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');
const { KardexService } = require('../dist/src/kardex/kardex.service');
const { StreamingAccountsService } = require('../dist/src/streaming-account/streaming-accounts.service');
const { AccountQueryDto } = require('../dist/src/streaming-account/dto/account-query.dto');
const company = Number(process.argv[2] ?? 2);
const prisma = new PrismaClient();
const svc = new StreamingAccountsService(prisma, new KardexService(prisma));
let ok = 0, fail = 0;
const t = (n, c, x = '') => { if (c) ok++; else { fail++; console.log('  ✗', n, x); } };
const rechaza = async (n, fn, st) => { try { await fn(); t(n, false, '(no lanzó)'); } catch (e) { t(n, e.status === st, `(status ${e.status}: ${e.message})`); } };
const HOY = (() => { const d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); })();
const day = (d) => Date.UTC(new Date(d).getUTCFullYear(), new Date(d).getUTCMonth(), new Date(d).getUTCDate());
const diasQueda = (d) => Math.ceil((day(d) - HOY.getTime()) / 86400000);

// ── lógica VIEJA del navegador (accounts-table.component.ts), tal cual ──
// Filtro de CUENTA (selección única), definido aparte con estado + días: así se prueba contra los datos y no contra el SQL
const cuentaOk = (a, f) => {
  const n = diasQueda(a.cutoffDate);
  if (f === 'ACTIVE') return a.status === 'ACTIVE' && n >= 0;
  if (f === 'TODAY') return a.status === 'ACTIVE' && n === 0;
  if (f === '1_3_DAYS') return a.status === 'ACTIVE' && n >= 1 && n <= 3;
  if (f === 'EXPIRED') return a.status !== 'INACTIVE' && (a.status === 'EXPIRED' || n < 0);
  if (f === 'INACTIVE') return a.status === 'INACTIVE';
  return true;
};
const coincidePerfil = (a, f) => {
  const ps = a.profiles ?? [];
  if (f === 'AVAILABLE') return ps.some((p) => p.status === 'AVAILABLE');
  if (f === 'PAUSED') return ps.some((p) => p.sales?.[0]?.status === 'PAUSED');
  // CORREGIDO respecto al navegador viejo: una venta PAUSADA (corte congelado, punto azul) no cuenta como vencida/por vencer
  return ps.some((p) => {
    const s = p.sales?.[0]; if (!s || p.status !== 'SOLD' || s.status === 'PAUSED') return false;
    const n = diasQueda(s.cutoffDate);
    return f === 'EXPIRED' ? n < 0 : f === 'TODAY' ? n === 0 : n >= 1 && n <= 3;
  });
};
const viejo = (todas, f) => todas.filter((a) => {
  const q = (f.search ?? '').trim().toLowerCase();
  if (q && ![a.platform?.name, a.email, a.password, a.supplier?.name, a.status].join(' ').toLowerCase().includes(q)) return false;
  if (f.platformId && a.platform.id !== f.platformId) return false;
  if (f.labelId && !(a.profiles ?? []).some((p) => p.labelId === f.labelId)) return false;
  if (f.account && !cuentaOk(a, f.account)) return false;
  if (f.profileAlert && !coincidePerfil(a, f.profileAlert)) return false;
  return true;
});
const todasLasPaginas = async (f, limit = 200) => {
  const out = []; let page = 1, meta;
  do { const r = await svc.findPage(company, { ...f, page, limit }, HOY); meta = r.meta; out.push(...r.data); page++; } while (meta.hasNext);
  return { rows: out, meta };
};
const ids = (l) => l.map((x) => x.id);
const mismos = (a, b) => a.length === b.length && [...a].sort((x, y) => x - y).every((v, i) => v === [...b].sort((x, y) => x - y)[i]);
const dto = async (b) => validate(plainToInstance(AccountQueryDto, b), { whitelist: true, forbidNonWhitelisted: true });

(async () => {
  const todas = await svc.findAll(company, 100000);
  console.log(`(${todas.length} cuentas no eliminadas en la empresa ${company})`);
  const plat = todas[0].platform.id;
  const platMas = Object.entries(todas.reduce((m, a) => ((m[a.platform.id] = (m[a.platform.id] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1])[0][0] * 1;
  const etiq = todas.flatMap((a) => a.profiles).find((p) => p.labelId)?.labelId;
  const unEmail = todas[Math.floor(todas.length / 2)].email;

  console.log('— Sin filtros: mismas cuentas, sin eliminadas, sin repetir');
  const { rows: all, meta } = await todasLasPaginas({});
  t('trae todas las cuentas no eliminadas', mismos(ids(all), ids(todas)) && meta.total === todas.length, `(${all.length} vs ${todas.length})`);
  t('ninguna repetida entre páginas', new Set(ids(all)).size === all.length);
  t('ninguna eliminada', all.every((a) => a.status !== 'DELETED'));

  console.log('— Orden fijo: creación ascendente (la cuenta nueva va al final)');
  t('orden por id ascendente', all.every((a, i) => i === 0 || all[i - 1].id < a.id));
  const maxId = Math.max(...todas.map((a) => a.id));
  t('la cuenta más nueva es la última de la última página', all[all.length - 1].id === maxId);
  const pa = (await svc.findPage(company, { page: 1, limit: 10 }, HOY)).data, pb = (await svc.findPage(company, { page: 2, limit: 10 }, HOY)).data;
  t('páginas consecutivas continúan el orden', pa[9].id < pb[0].id && !pa.some((x) => pb.some((y) => y.id === x.id)));
  const meta2 = (await svc.findPage(company, { page: 2, limit: 10 }, HOY)).meta;
  t('meta de paginación', meta2.total === todas.length && meta2.page === 2 && meta2.limit === 10 && meta2.totalPages === Math.ceil(todas.length / 10) && meta2.hasPrev && meta2.hasNext);
  t('página fuera de rango = vacía', (await svc.findPage(company, { page: 99999, limit: 50 }, HOY)).data.length === 0);
  const porPlat = (await svc.findPage(company, { platformId: platMas, page: 1, limit: 2000 }, HOY)).data;
  t('una plataforma sin paginar: todas en una sola página, también por id', porPlat.length === todas.filter((a) => a.platform.id === platMas).length && porPlat.every((a, i) => i === 0 || porPlat[i - 1].id < a.id));
  t('el orden no cambia al repetir la consulta (nada se mueve)', JSON.stringify(ids((await svc.findPage(company, { page: 1, limit: 50 }, HOY)).data)) === JSON.stringify(ids((await svc.findPage(company, { page: 1, limit: 50 }, HOY)).data)));

  console.log('— Filtros: iguales a los que hacía el navegador');
  const casos = [
    ['plataforma (la más grande)', { platformId: platMas }],
    ['plataforma otra', { platformId: plat }],
    ['cuenta: activas (no vencidas)', { account: 'ACTIVE' }],
    ['cuenta: vence hoy', { account: 'TODAY' }],
    ['cuenta: 1-3 días', { account: '1_3_DAYS' }],
    ['cuenta: vencidas', { account: 'EXPIRED' }],
    ['cuenta: inactivas', { account: 'INACTIVE' }],
    ['perfiles: disponibles', { profileAlert: 'AVAILABLE' }],
    ['perfiles: pausados', { profileAlert: 'PAUSED' }],
    ['perfiles: vencidos', { profileAlert: 'EXPIRED' }],
    ['perfiles: vence hoy', { profileAlert: 'TODAY' }],
    ['perfiles: 1-3 días', { profileAlert: '1_3_DAYS' }],
    ['búsqueda: "gmail"', { search: 'gmail' }],
    ['búsqueda en mayúsculas', { search: 'GMAIL' }],
    ['búsqueda: un email entero', { search: unEmail }],
    ['búsqueda: nombre de plataforma', { search: todas[0].platform.name.slice(0, 4) }],
    ['búsqueda: proveedor', { search: todas[0].supplier.name.slice(0, 3) }],
    ['búsqueda: estado "active"', { search: 'active' }],
    ['combinado: plataforma + activas', { platformId: platMas, account: 'ACTIVE' }],
    ['combinado: búsqueda + perfiles disponibles', { search: 'gmail', profileAlert: 'AVAILABLE' }],
  ];
  if (etiq) casos.push(['etiqueta', { labelId: etiq }], ['etiqueta + disponibles', { labelId: etiq, profileAlert: 'AVAILABLE' }]);
  for (const [n, f] of casos) {
    const { rows } = await todasLasPaginas(f);
    const esperado = viejo(todas, f);
    t(`${n} (${esperado.length})`, mismos(ids(rows), ids(esperado)), `(servidor ${rows.length} vs navegador ${esperado.length})`);
  }
  t('hay datos en cada vista de cuenta (la prueba no es vacía)', ['ACTIVE', 'EXPIRED', 'INACTIVE'].every((g) => viejo(todas, { account: g }).length > 0), JSON.stringify(Object.fromEntries(['ACTIVE', 'TODAY', '1_3_DAYS', 'EXPIRED', 'INACTIVE'].map((g) => [g, viejo(todas, { account: g }).length]))));

  console.log('— Coherencia de los filtros de cuenta (nada contradictorio)');
  const vA = (await todasLasPaginas({ account: 'ACTIVE' })).rows, vE = (await todasLasPaginas({ account: 'EXPIRED' })).rows, vI = (await todasLasPaginas({ account: 'INACTIVE' })).rows;
  const vT = (await todasLasPaginas({ account: 'TODAY' })).rows, v13 = (await todasLasPaginas({ account: '1_3_DAYS' })).rows;
  const idsA = new Set(ids(vA)), idsE = new Set(ids(vE)), idsI = new Set(ids(vI));
  t('Activas + Vencidas + Inactivas = todas las cuentas', vA.length + vE.length + vI.length === todas.length, `(${vA.length}+${vE.length}+${vI.length} vs ${todas.length})`);
  t('ninguna cuenta está en dos de esas vistas a la vez', !ids(vA).some((i) => idsE.has(i) || idsI.has(i)) && !ids(vE).some((i) => idsI.has(i)));
  t('Vence hoy y 1-3 días son de cuentas activas (subconjunto de Activas)', [...vT, ...v13].every((a) => idsA.has(a.id)));
  t('Vencidas: ninguna inactiva ni con corte futuro', vE.every((a) => a.status !== 'INACTIVE' && (a.status === 'EXPIRED' || diasQueda(a.cutoffDate) < 0)));
  t('Activas: todas ACTIVE y no vencidas', vA.every((a) => a.status === 'ACTIVE' && diasQueda(a.cutoffDate) >= 0));
  t('Inactivas: nunca aparecen en alertas de fecha', ![...vT, ...v13, ...vE].some((a) => a.status === 'INACTIVE'));
  t('% se busca literal (no comodín)', (await svc.findPage(company, { search: '%', page: 1, limit: 50 }, HOY)).data.every((a) => /%/.test([a.email, a.password, a.supplier.name, a.platform.name].join(''))));
  t('_ se busca literal', (await svc.findPage(company, { search: '_', page: 1, limit: 200 }, HOY)).data.every((a) => /_/.test([a.email, a.password, a.supplier.name, a.platform.name, a.status].join(''))));
  t('comilla simple no rompe la consulta', (await svc.findPage(company, { search: "o'brien", page: 1, limit: 50 }, HOY)).meta.total >= 0);

  console.log('— Forma de cada fila y sus perfiles = los de la lista vieja');
  const porId = new Map(todas.map((a) => [a.id, a]));
  let malas = 0, detalle = '';
  for (const a of all) {
    const v = porId.get(a.id);
    const pAn = a.profiles, pVi = v.profiles;
    const igualPerfiles = pAn.length === pVi.length && pAn.every((p, i) => {
      const w = pVi[i]; const s1 = p.sales[0], s2 = w.sales[0];
      return p.id === w.id && p.profileNo === w.profileNo && p.status === w.status && (p.labelId ?? null) === (w.labelId ?? null) && (p.label?.color ?? null) === (w.label?.color ?? null) && (p.label?.name ?? null) === (w.label?.name ?? null)
        && (s1?.id ?? null) === (s2?.id ?? null) && (s1?.status ?? null) === (s2?.status ?? null) && (s1 ? +new Date(s1.cutoffDate) === +new Date(s2.cutoffDate) : true);
    });
    const igualCuenta = a.email === v.email && a.password === v.password && a.status === v.status && a.profilesTotal === v.profilesTotal && a.durationDays === v.durationDays && +new Date(a.cutoffDate) === +new Date(v.cutoffDate) && +new Date(a.purchaseDate) === +new Date(v.purchaseDate) && Number(a.totalCost) === Number(v.totalCost) && (a.notes ?? null) === (v.notes ?? null) && a.platform.id === v.platform.id && a.platform.name === v.platform.name && a.supplier.id === v.supplier.id && a.supplier.name === v.supplier.name && a.platformId === v.platform.id;
    if (!igualPerfiles || !igualCuenta) { malas++; detalle ||= `id ${a.id}: perfiles=${igualPerfiles} cuenta=${igualCuenta}`; }
  }
  t(`las ${all.length} filas coinciden campo por campo (cuenta + perfiles + etiqueta + última venta)`, malas === 0, `(${malas} distintas; ej. ${detalle})`);
  t('las fechas llegan como Date/ISO válidas', all.every((a) => !isNaN(new Date(a.cutoffDate)) && a.profiles.every((p) => p.sales.every((s) => /Z$/.test(s.cutoffDate)))));
  t('cada cuenta trae sus perfiles ordenados', all.every((a) => a.profiles.every((p, i) => i === 0 || a.profiles[i - 1].profileNo < p.profileNo)));

  console.log('— Aislamiento y DTO');
  const [otra] = await prisma.$queryRawUnsafe(`select company_id c from streaming_accounts where company_id<>$1 limit 1`, company);
  if (otra) t('no mezcla cuentas de otra empresa', !mismos(ids((await todasLasPaginas({})).rows).slice(0, 1), []) && (await svc.findPage(otra.c, { page: 1, limit: 200 }, HOY)).data.every((a) => !porId.has(a.id)));
  t('DTO: valores válidos', (await dto({ page: '2', limit: '50', account: '1_3_DAYS', profileAlert: 'PAUSED', platformId: '3', labelId: '4', search: 'x' })).length === 0);
  t('DTO: ya no existe orden por columnas (sortBy/sortOrder se rechazan)', (await dto({ sortBy: 'email' })).length > 0 && (await dto({ sortOrder: 'desc' })).length > 0);
  t('DTO: limit 2001 rechazado, 2000 válido', (await dto({ limit: '2001' })).length > 0 && (await dto({ limit: '2000' })).length === 0);
  t('DTO: page 0', (await dto({ page: '0' })).length > 0);
  t('DTO: filtro de cuenta inválido', (await dto({ account: 'AYER' })).length > 0);
  t('DTO: ya no existen status/alert sueltos ni "+3 días"', (await dto({ status: 'ACTIVE' })).length > 0 && (await dto({ alert: 'EXPIRED' })).length > 0 && (await dto({ account: 'MORE_3_DAYS' })).length > 0 && (await dto({ profileAlert: 'MORE_3_DAYS' })).length > 0);
  t('DTO: campo desconocido', (await dto({ foo: 1 })).length > 0);

  console.log('— Destinos para reemplazo/transferencia (targets)');
  const tg = await svc.targets(company, platMas);
  const esp = todas.filter((a) => a.platform.id === platMas && a.status === 'ACTIVE');
  t('solo cuentas ACTIVAS de esa plataforma', mismos(ids(tg), ids(esp)) && tg.every((a) => a.status === 'ACTIVE' && a.platformId === platMas), `(${tg.length} vs ${esp.length})`);
  t('con perfiles (id, número, estado) iguales', tg.every((a) => { const v = porId.get(a.id); return a.profiles.length === v.profiles.length && a.profiles.every((p, i) => p.id === v.profiles[i].id && p.status === v.profiles[i].status && p.profileNo === v.profiles[i].profileNo); }));
  t('otra empresa → vacío', (await svc.targets(company + 1000, platMas)).length === 0);
  global.__done = true;
})().catch((e) => { fail++; console.log('ERROR INESPERADO', e); }).finally(async () => {
  console.log(`\n${ok} correctas, ${fail} con fallo`);
  await prisma.$disconnect(); process.exit(fail ? 1 : 0);
});
