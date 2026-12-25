/**
 * MIGRACIÓN DEL KARDEX AL MODELO DE LOTES (una sola vez por empresa).
 *
 *   node scripts/migrar-kardex-a-lotes.js --company 2            → SIMULACIÓN (no escribe nada)
 *   node scripts/migrar-kardex-a-lotes.js --company 2 --apply    → aplica
 *
 * Qué hace (todo en UNA transacción al aplicar):
 *  1. Recupera las renovaciones del sistema anterior desde el kardex (movimientos ACCOUNT_RENEWAL) y las
 *     guarda en `account_renewals`; la cuenta queda con su COMPRA INICIAL (desde que entró al sistema hasta
 *     donde empieza la primera renovación). Cuentas sin renovaciones: no se tocan.
 *  2. Archiva el kardex viejo en el esquema `archivo` (kardex_movements / cost_items) y lo deja en cero.
 *  3. Entrada de APERTURA como si todo hubiera entrado hoy: por cada cuenta ACTIVE, perfiles × días que le
 *     quedan − lo ya vendido (ventas vigentes), al costo diario de su compra vigente. Una sola entrada por
 *     cuenta. Vencidas e inactivas no entran. `registered_on` de cuentas y renovaciones = hoy.
 *  `created_at` de la cuenta (primera vez en el sistema) y de cada renovación (cuándo se hizo) se conservan.
 *
 * Seguridad: se niega a correr contra la base de producción (ep-frosty-recipe-akq3ulek) y si la empresa ya
 * fue migrada (hay filas suyas en archivo.kardex_movements) salvo --force.
 */
const fs = require('fs');
const { PrismaClient } = require('@prisma/client');

const PROD_HOST = 'ep-frosty-recipe-akq3ulek';
const url = process.env.DATABASE_URL || '';
if (!url) { console.error('Falta DATABASE_URL'); process.exit(3); }
// Producción: SOLO con --allow-prod Y la variable CONFIRMO_PRODUCCION=SI (a propósito, dos pasos). Sin eso se niega.
const IS_PROD = url.includes(PROD_HOST);
if (IS_PROD && !(process.argv.includes('--allow-prod') && process.env.CONFIRMO_PRODUCCION === 'SI')) {
  console.error('ABORTADO: esta es la base de PRODUCCIÓN. Para correrla (después de un backup en Neon y de aplicar las migraciones): --allow-prod con CONFIRMO_PRODUCCION=SI. Primero la simulación (sin --apply).');
  process.exit(3);
}

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const COMPANY = Number(opt('--company'));
const APPLY = flag('--apply');
const FORCE = flag('--force');
if (!COMPANY) { console.error('Indica la empresa: --company <id>'); process.exit(2); }

const prisma = new PrismaClient();
const DAY = 86400000;
const d = (iso) => { const [y, m, dd] = iso.split('-').map(Number); return Date.UTC(y, m - 1, dd); };
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const diff = (a, b) => Math.round((d(a) - d(b)) / DAY); // a − b en días
const add = (isoStr, n) => iso(d(isoStr) + n * DAY);
const num = (x) => Number(x);
const r4 = (x) => Math.round(x * 1e4) / 1e4;

(async () => {
  const host = (url.match(/@([^/]+)/) || [])[1];
  console.log(`Base: ${host}  |  empresa ${COMPANY}  |  modo: ${APPLY ? 'APLICAR' : 'SIMULACIÓN'}\n`);

  const [{ today }] = await prisma.$queryRawUnsafe(`select to_char((now() at time zone 'America/Guayaquil')::date,'YYYY-MM-DD') today`);
  console.log('Hoy (Ecuador):', today);

  // las migraciones de esquema deben estar aplicadas (si no, aquí se cae antes de escribir nada)
  const mig = await prisma.$queryRawUnsafe(`select count(*)::int n from _prisma_migrations where migration_name in ('20261219230000_renovaciones_cuentas','20261223120000_registro_y_ajustes_de_compras') and finished_at is not null`);
  if (mig[0].n !== 2) { console.error('Faltan migraciones de esquema por aplicar (renovaciones_cuentas / registro_y_ajustes_de_compras). Corre prisma migrate deploy primero.'); process.exit(5); }

  // ¿ya migrada?
  const hasArchive = (await prisma.$queryRawUnsafe(`select to_regclass('archivo.kardex_movements')::text as t`))[0].t;
  if (hasArchive) {
    const [{ n }] = await prisma.$queryRawUnsafe(`select count(*)::int n from archivo.kardex_movements where company_id = ${COMPANY}`);
    if (n > 0 && !FORCE) { console.error(`La empresa ${COMPANY} ya fue migrada (${n} movimientos archivados). Usa --force solo si sabes lo que haces.`); process.exit(4); }
  }

  const accounts = await prisma.$queryRawUnsafe(`
    select a.id, a.email, a.platform_id pid, a.supplier_id sid, a.status::text status, a.profiles_total pt,
           a.duration_days dd, to_char(a.purchase_date,'YYYY-MM-DD') pd, to_char(a.cutoff_date,'YYYY-MM-DD') cd,
           a.total_cost::float8 cost,
           to_char((a.created_at at time zone 'UTC') at time zone 'America/Guayaquil','YYYY-MM-DD') created,
           (select count(*)::int from account_renewals r where r.account_id = a.id) own_ren
      from streaming_accounts a
     where a.company_id = ${COMPANY} and a.status <> 'DELETED' order by a.id`);
  const platforms = await prisma.$queryRawUnsafe(`select id, name from streaming_platforms where company_id = ${COMPANY}`);
  const pname = Object.fromEntries(platforms.map((p) => [p.id, p.name]));

  const mv = await prisma.$queryRawUnsafe(`
    select m.id, m.account_id aid, m.type::text type, m.ref_type::text ref, m.qty, m.unit_cost::float8 uc, m.total_cost::float8 tc,
           to_char((m.created_at at time zone 'UTC') at time zone 'America/Guayaquil','YYYY-MM-DD') as day, m.created_at
      from kardex_movements m
     where m.company_id = ${COMPANY} and m.account_id is not null
       and m.ref_type in ('ACCOUNT_PURCHASE','ACCOUNT_RENEWAL','ACCOUNT_DELETION')
     order by m.id`);
  const mvBy = new Map();
  for (const m of mv) { if (!mvBy.has(m.aid)) mvBy.set(m.aid, []); mvBy.get(m.aid).push(m); }

  const sales = await prisma.$queryRawUnsafe(`
    select s.account_id aid, to_char(s.cutoff_date,'YYYY-MM-DD') cd
      from streaming_sales s join streaming_accounts a on a.id = s.account_id
     where a.company_id = ${COMPANY} and s.status in ('ACTIVE','PAUSED')`);
  const salesBy = new Map();
  for (const s of sales) { if (!salesBy.has(s.aid)) salesBy.set(s.aid, []); salesBy.get(s.aid).push(s); }

  // ---------- 1) reconstruir lotes por cuenta ----------
  const plan = []; // una fila por cuenta
  const flags = {};
  const flag1 = (a, f) => { (a.flags ||= []).push(f); flags[f] = (flags[f] || 0) + 1; };
  const daysHist = {};

  for (const a of accounts) {
    const row = { a, flags: null, renewals: [], initial: null, lots: null, reconstructed: false };
    const list = mvBy.get(a.id) || [];
    // ciclo actual: después de la última baja
    let cycleStart = 0;
    for (const m of list) if (m.ref === 'ACCOUNT_DELETION') cycleStart = m.id;
    const cyc = list.filter((m) => m.id > cycleStart);
    const purchases = cyc.filter((m) => m.ref === 'ACCOUNT_PURCHASE' && m.type === 'IN');
    const rens = cyc.filter((m) => m.ref === 'ACCOUNT_RENEWAL' && m.type === 'IN');

    if (rens.length > 0 && a.own_ren === 0 && a.pt > 0) {
      row.reconstructed = true;
      const n = rens.length;
      // períodos hacia atrás desde el corte actual
      let end = a.cd;
      const rev = [];
      for (let i = n - 1; i >= 0; i--) {
        const m = rens[i];
        const isLast = i === n - 1;
        let days, cost;
        if (isLast) {
          days = a.dd; cost = a.cost; // la última renovación = datos actuales de la cuenta
          if (m.qty !== a.pt * a.dd) flag1(a, 'ULTIMA_NO_COINCIDE');
        } else {
          days = m.qty / a.pt;
          cost = m.tc;
          if (!Number.isInteger(days)) { flag1(a, 'DIAS_NO_ENTEROS'); days = Math.round(days); }
        }
        if (days < 1) { flag1(a, 'DIAS_CERO'); days = 1; }
        daysHist[days] = (daysHist[days] || 0) + 1;
        const start = add(end, -days);
        rev.push({ start, end, days, cost, bought: isLast ? a.pd : m.day, registered: m.day, createdAt: m.created_at, prevCutoff: start });
        end = start;
      }
      row.renewals = rev.reverse();
      const S1 = row.renewals[0].start;
      // compra inicial: desde que entró al sistema (o 1 día de respaldo) hasta donde empieza la 1.ª renovación
      const p0 = purchases[purchases.length - 1];
      const uc0 = p0 ? p0.uc : (a.dd > 0 ? a.cost / a.pt / a.dd : 0);
      if (!p0) flag1(a, 'SIN_COMPRA_INICIAL');
      let iStart = a.created;
      if (diff(S1, iStart) < 1) {
        flag1(a, 'CADENA_ANTES_DE_ENTRAR');
        const fall = p0 ? Math.max(1, Math.round(p0.qty / a.pt)) : 1;
        iStart = add(S1, -fall);
      }
      const iDays = diff(S1, iStart);
      row.initial = { start: iStart, end: S1, days: iDays, cost: r4(uc0 * a.pt * iDays), uc: uc0 };
      row.lots = [{ start: iStart, end: S1, days: iDays, cost: row.initial.cost }, ...row.renewals.map((r) => ({ start: r.start, end: r.end, days: r.days, cost: r.cost }))];
    } else {
      row.lots = [{ start: a.pd, end: a.cd, days: a.dd, cost: a.cost }];
    }
    row.flags = a.flags || [];
    plan.push(row);
  }

  // ---------- 2) apertura por cuenta ----------
  const perPlat = new Map(); // pid -> {stock, avg, inQty, value, accounts}
  let totalOpening = 0;
  const openings = [];
  for (const row of plan) {
    const a = row.a;
    row.opening = null;
    if (a.status !== 'ACTIVE') continue;
    const left = Math.max(0, diff(a.cd, today));
    if (left === 0) continue;
    // lote vigente: el último cuyo inicio ≤ hoy (o el primero si todos empiezan después)
    let cur = row.lots[0];
    for (const l of row.lots) if (diff(l.start, today) <= 0) cur = l;
    const uc = cur.days > 0 ? cur.cost / a.pt / cur.days : 0;
    const full = a.pt * left;
    let sold = 0;
    for (const s of salesBy.get(a.id) || []) sold += Math.max(0, diff(s.cd < a.cd ? s.cd : a.cd, today));
    const net = Math.max(0, full - sold);
    row.opening = { left, full, sold, net, uc: r4(uc) };
    if (net > 0) openings.push({ row, net, uc });
  }
  // stock/avg corrido por plataforma (misma fórmula del kardex)
  const movRows = [];
  const itemState = new Map();
  for (const { row, net, uc } of openings) {
    const a = row.a;
    const st = itemState.get(a.pid) || { stock: 0, avg: 0 };
    const ns = st.stock + net;
    const avg = ns <= 0 ? 0 : st.stock <= 0 ? uc : (st.avg * st.stock + uc * net) / ns;
    st.stock = ns; st.avg = avg; itemState.set(a.pid, st);
    movRows.push({ aid: a.id, pid: a.pid, qty: net, uc: r4(uc), tc: r4(uc * net), stockAfter: ns, avgAfter: r4(avg) });
    totalOpening += net;
  }

  // ---------- informe ----------
  const rec = plan.filter((p) => p.reconstructed);
  const totRen = rec.reduce((s, p) => s + p.renewals.length, 0);
  const byStatus = {};
  for (const p of plan) byStatus[p.a.status] = (byStatus[p.a.status] || 0) + 1;
  console.log('\n=== CUENTAS ===');
  console.table(byStatus);
  console.log(`Con renovaciones del sistema anterior a recuperar: ${rec.length} cuentas, ${totRen} renovaciones`);
  console.log('Marcas de revisión:', Object.keys(flags).length ? flags : 'ninguna');
  console.log('Días de las renovaciones recuperadas (días: cantidad):');
  console.log(Object.entries(daysHist).sort((x, y) => y[1] - x[1]).slice(0, 14).map(([k, v]) => `${k}d×${v}`).join('  '));
  const old = await prisma.$queryRawUnsafe(`select count(*)::int movs, coalesce(sum(case when type::text='IN' then total_cost else 0 end),0)::float8 v from kardex_movements where company_id=${COMPANY}`);
  const oldItems = await prisma.$queryRawUnsafe(`select platform_id pid, stock, avg_cost::float8 avg from cost_items where company_id=${COMPANY}`);
  console.log(`\n=== KARDEX ===\nMovimientos que se archivan: ${old[0].movs}`);
  const rowsPlat = [];
  let sumOldStock = 0, sumNewStock = 0, sumOldVal = 0, sumNewVal = 0;
  for (const it of oldItems) {
    const ns = itemState.get(it.pid) || { stock: 0, avg: 0 };
    rowsPlat.push({ plataforma: pname[it.pid], 'stock antes': it.stock, 'costo prom. antes': r4(it.avg), 'valor antes $': Math.round(it.stock * it.avg), 'stock apertura': ns.stock, 'costo prom. nuevo': r4(ns.avg), 'valor nuevo $': Math.round(ns.stock * ns.avg) });
    sumOldStock += it.stock; sumNewStock += ns.stock; sumOldVal += it.stock * it.avg; sumNewVal += ns.stock * ns.avg;
  }
  rowsPlat.sort((a, b) => b['stock antes'] - a['stock antes']);
  console.table(rowsPlat);
  console.log(`TOTAL stock: ${sumOldStock} → ${sumNewStock} perfil-días | valor: $${Math.round(sumOldVal)} → $${Math.round(sumNewVal)}`);
  console.log(`Entradas de apertura: ${movRows.length} (una por cuenta activa con días por delante)`);

  const sample = plan.filter((p) => p.reconstructed).sort((a, b) => b.renewals.length - a.renewals.length).slice(0, 1).concat(plan.filter((p) => /vx009@jotavix/.test(p.a.email)));
  for (const p of sample) {
    console.log(`\n--- ejemplo: #${p.a.id} ${p.a.email} (${pname[p.a.pid]}, ${p.a.pt} perfiles, corte ${p.a.cd}) entró al sistema ${p.a.created}`);
    console.log(`   inicial: ${p.initial.start} → ${p.initial.end} (${p.initial.days} d, $${p.initial.cost})`);
    p.renewals.forEach((r, i) => console.log(`   renovación ${i + 1}: ${r.start} → ${r.end} (${r.days} d, $${r.cost}) registrada ${r.registered}`));
    console.log('   apertura:', p.opening);
  }

  // CSV para revisar
  const csv = ['cuenta_id;correo;plataforma;estado;perfiles;entro_al_sistema;renovaciones_recuperadas;inicial_desde;inicial_hasta;corte;marcas;apertura_dias_netos;costo_diario'];
  for (const p of plan) {
    csv.push([p.a.id, p.a.email, pname[p.a.pid], p.a.status, p.a.pt, p.a.created, p.renewals.length, p.initial?.start ?? '', p.initial?.end ?? '', p.a.cd, p.flags.join('|'), p.opening?.net ?? 0, p.opening?.uc ?? ''].join(';'));
  }
  const csvPath = '/Users/joseph/Proyectos/piensa3ro/migracion-kardex-simulacion.csv';
  fs.writeFileSync(csvPath, csv.join('\n'));
  console.log('\nDetalle por cuenta:', csvPath);

  if (!APPLY) { console.log('\nSIMULACIÓN: no se escribió nada. Para aplicar: --apply'); await prisma.$disconnect(); return; }

  // ---------- APLICAR ----------
  console.log('\nAplicando…');
  await prisma.$transaction(async (tx) => {
    // Bloquea escrituras al kardex mientras migra y comprueba que no cambió desde la simulación
    await tx.$executeRawUnsafe(`lock table kardex_movements, cost_items in share row exclusive mode`);
    const [now0] = await tx.$queryRawUnsafe(`select count(*)::int n, coalesce(max(id),0)::int mx from kardex_movements where company_id = ${COMPANY}`);
    if (now0.n !== old[0].movs) throw new Error(`El kardex cambió desde la simulación (${old[0].movs} → ${now0.n} movimientos): vuelve a correr la simulación y aplica en un momento sin actividad.`);
    await tx.$executeRawUnsafe(`create schema if not exists archivo`);
    await tx.$executeRawUnsafe(`create table if not exists archivo.kardex_movements (like public.kardex_movements)`);
    await tx.$executeRawUnsafe(`create table if not exists archivo.cost_items (like public.cost_items)`);
    await tx.$executeRawUnsafe(`insert into archivo.kardex_movements select * from public.kardex_movements where company_id = ${COMPANY}`);
    await tx.$executeRawUnsafe(`insert into archivo.cost_items select * from public.cost_items where company_id = ${COMPANY}`);
    const [{ n }] = await tx.$queryRawUnsafe(`select count(*)::int n from archivo.kardex_movements where company_id = ${COMPANY}`);
    if (n !== old[0].movs) throw new Error(`El archivo no coincide (${n} vs ${old[0].movs}); se cancela todo.`);

    // renovaciones + compra inicial
    for (const p of rec) {
      const a = p.a;
      await tx.$executeRawUnsafe(
        `update streaming_accounts set purchase_date = $1::date, duration_days = $2, total_cost = $3, updated_at = now() where id = $4`,
        p.initial.start, p.initial.days, p.initial.cost, a.id);
      let prevEnd = p.initial.end; // = inicio de la 1.ª renovación
      for (let i = 0; i < p.renewals.length; i++) {
        const r = p.renewals[i];
        await tx.$executeRawUnsafe(
          `insert into account_renewals (company_id, account_id, supplier_id, purchase_date, period_start, period_end, duration_days, total_cost,
                                         previous_cutoff_date, previous_status, registered_on, created_at)
           values ($1,$2,$3,$4::date,$5::date,$6::date,$7,$8,$9::date,'ACTIVE'::"StreamingAccountStatus", $10::date, $11)`,
          COMPANY, a.id, a.sid, r.bought, r.start, r.end, r.days, r.cost, i === 0 ? p.initial.end : prevEnd, today, r.createdAt);
        prevEnd = r.end;
      }
    }
    // día de registro = hoy para todas las cuentas y sus renovaciones (como si todo hubiera entrado hoy)
    await tx.$executeRawUnsafe(`update streaming_accounts set registered_on = $1::date where company_id = ${COMPANY} and status <> 'DELETED'`, today);

    // kardex en cero + apertura
    await tx.$executeRawUnsafe(`delete from kardex_movements where company_id = ${COMPANY}`);
    await tx.$executeRawUnsafe(`update cost_items set stock = 0, avg_cost = 0, updated_at = now() where company_id = ${COMPANY}`);
    for (const pid of new Set(movRows.map((m) => m.pid))) {
      await tx.$executeRawUnsafe(`insert into cost_items (company_id, platform_id, unit, stock, avg_cost, updated_at) values (${COMPANY}, $1, 'PROFILE_DAY', 0, 0, now()) on conflict (company_id, platform_id) do nothing`, pid);
    }
    const items = await tx.$queryRawUnsafe(`select id, platform_id pid from cost_items where company_id = ${COMPANY}`);
    const itemId = Object.fromEntries(items.map((i) => [i.pid, i.id]));
    for (let i = 0; i < movRows.length; i += 200) {
      const chunk = movRows.slice(i, i + 200);
      const vals = chunk.map((m) => `(${COMPANY}, ${itemId[m.pid]}, 'IN'::"KardexType", 'ACCOUNT_PURCHASE'::"KardexRefType", ${m.qty}, ${m.uc}, ${m.tc}, ${m.stockAfter}, ${m.avgAfter}, ${m.aid}, now())`).join(',');
      await tx.$executeRawUnsafe(`insert into kardex_movements (company_id, item_id, type, ref_type, qty, unit_cost, total_cost, stock_after, avg_cost_after, account_id, created_at) values ${vals}`);
    }
    for (const [pid, st] of itemState) {
      await tx.$executeRawUnsafe(`update cost_items set stock = $1, avg_cost = $2, updated_at = now() where id = $3`, st.stock, r4(st.avg), itemId[pid]);
    }
    // comprobación interna: stock de cada plataforma = suma de sus movimientos
    const bad = await tx.$queryRawUnsafe(`
      select i.platform_id from cost_items i left join (select item_id, sum(case when type::text='IN' then qty else -qty end) s from kardex_movements group by 1) m on m.item_id = i.id
       where i.company_id = ${COMPANY} and i.stock <> coalesce(m.s,0)`);
    if (bad.length) throw new Error('El stock no coincide con los movimientos; se cancela todo.');
  }, { timeout: 300000, maxWait: 30000 });
  console.log('LISTO: migración aplicada. El kardex viejo quedó en el esquema "archivo".');
  await prisma.$disconnect();
})().catch(async (e) => { console.error('ERROR:', e.message); await prisma.$disconnect(); process.exit(1); });
