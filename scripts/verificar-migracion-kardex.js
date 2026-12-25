/** Comprobador (SOLO LECTURA) de la migración del kardex al modelo de lotes. node scripts/verificar-migracion-kardex.js <empresa> */
const { PrismaClient } = require('@prisma/client');
const url = process.env.DATABASE_URL || '';
// Solo lectura: se puede usar también contra producción para comprobar después de migrar.
const C = Number(process.argv[2]); if (!C) { console.error('Indica la empresa'); process.exit(2); }
const p = new PrismaClient();
let ok = 0, bad = 0;
const t = (n, c, extra = '') => { if (c) ok++; else bad++; console.log(`  ${c ? '✓' : '✗'} ${n}${c ? '' : ' ' + extra}`); };
const q = (s) => p.$queryRawUnsafe(s);
(async () => {
  const [{ today }] = await q(`select to_char((now() at time zone 'America/Guayaquil')::date,'YYYY-MM-DD') today`);
  console.log('— Archivo');
  const [a] = await q(`select (select count(*)::int from archivo.kardex_movements where company_id=${C}) mov, (select count(*)::int from archivo.cost_items where company_id=${C}) it`);
  t(`kardex viejo archivado (${a.mov} movimientos, ${a.it} plataformas)`, a.mov > 0 && a.it > 0);
  const [ci] = await q(`select count(*)::int n from cost_items where company_id=${C}`);
  t('las plataformas siguen en cost_items', ci.n === a.it, `(${ci.n} vs ${a.it})`);

  console.log('— Kardex nuevo');
  const badStock = await q(`select i.platform_id from cost_items i left join (select item_id, sum(case when type::text='IN' then qty else -qty end) s from kardex_movements group by 1) m on m.item_id=i.id where i.company_id=${C} and i.stock <> coalesce(m.s,0)`);
  t('stock de cada plataforma = suma de sus movimientos', badStock.length === 0);
  const badAfter = await q(`select count(*)::int n from (select id, stock_after, sum(case when type::text='IN' then qty else -qty end) over (partition by item_id order by id) run from kardex_movements where company_id=${C}) x where stock_after <> run`);
  t('stock_after de cada movimiento = acumulado', badAfter[0].n === 0);
  const neg = await q(`select count(*)::int n from cost_items where company_id=${C} and (stock < 0 or avg_cost < 0)`);
  t('ninguna plataforma con stock o costo negativo', neg[0].n === 0);
  const noAcc = await q(`select count(*)::int n from kardex_movements where company_id=${C} and account_id is null`);
  t('todo movimiento pertenece a una cuenta', noAcc[0].n === 0);
  const wrongSt = await q(`select count(*)::int n from kardex_movements m join streaming_accounts a on a.id=m.account_id where m.company_id=${C} and a.status <> 'ACTIVE'`);
  t('solo las cuentas activas tienen movimientos', wrongSt[0].n === 0);
  const dup = await q(`select count(*)::int n from (select account_id from kardex_movements where company_id=${C} group by 1 having count(*)>1) x`);
  t('una sola entrada de apertura por cuenta', dup[0].n === 0);

  console.log('— La apertura coincide con una cuenta independiente (SQL)');
  const exp = await q(`
    with act as (select a.id, a.profiles_total pt, greatest(0,(a.cutoff_date::date - '${today}'::date)) left_d from streaming_accounts a where a.company_id=${C} and a.status='ACTIVE'),
    sold as (select s.account_id, sum(greatest(0, (least(s.cutoff_date::date, a.cutoff_date::date) - '${today}'::date))) d from streaming_sales s join streaming_accounts a on a.id=s.account_id where a.company_id=${C} and a.status='ACTIVE' and s.status in ('ACTIVE','PAUSED') group by 1)
    select coalesce(sum(greatest(0, act.pt*act.left_d - coalesce(sold.d,0))),0)::int e from act left join sold on sold.account_id=act.id`);
  const [st] = await q(`select coalesce(sum(stock),0)::int s from cost_items where company_id=${C}`);
  t(`stock total ${st.s} = perfiles × días que quedan − vendido (${exp[0].e})`, st.s === exp[0].e);
  const val = await q(`select round(coalesce(sum(i.stock*i.avg_cost),0)::numeric,2)::float8 v, round(coalesce(sum(m.total_cost),0)::numeric,2)::float8 mv from cost_items i left join (select item_id, sum(total_cost) total_cost from kardex_movements group by 1) m on m.item_id=i.id where i.company_id=${C}`);
  t(`valor del inventario ($${val[0].v}) ≈ suma de las entradas ($${val[0].mv})`, Math.abs(val[0].v - val[0].mv) < 1);

  console.log('— Renovaciones recuperadas');
  const ren = await q(`select count(*)::int n, count(distinct account_id)::int c from account_renewals r join streaming_accounts a on a.id=r.account_id where a.company_id=${C}`);
  t(`${ren[0].n} renovaciones en ${ren[0].c} cuentas`, ren[0].n > 0);
  const chain = await q(`
    with r as (select r.*, a.cutoff_date a_cut, a.purchase_date a_pd, a.duration_days a_dd, lag(r.period_end) over (partition by r.account_id order by r.period_start, r.id) prev_end,
                      row_number() over (partition by r.account_id order by r.period_start, r.id) rn, count(*) over (partition by r.account_id) cnt
               from account_renewals r join streaming_accounts a on a.id=r.account_id where a.company_id=${C} and r.archived_at is null)
    select
      count(*) filter (where period_end::date - period_start::date <> duration_days)::int dur,
      count(*) filter (where rn=1 and period_start::date <> (a_pd::date + a_dd))::int ini,
      count(*) filter (where rn>1 and period_start <> prev_end)::int hueco,
      count(*) filter (where rn=cnt and period_end <> a_cut)::int fin,
      count(*) filter (where rn=1 and previous_cutoff_date <> period_start)::int prev
    from r`);
  t('cada renovación dura lo que dice (fin − inicio)', chain[0].dur === 0, `(${chain[0].dur})`);
  t('la compra inicial termina donde empieza la 1.ª renovación', chain[0].ini === 0, `(${chain[0].ini})`);
  t('renovaciones encadenadas sin huecos ni solapes', chain[0].hueco === 0, `(${chain[0].hueco})`);
  t('la última renovación termina en el corte de la cuenta', chain[0].fin === 0, `(${chain[0].fin})`);
  t('el corte previo de la 1.ª renovación = fin de la inicial', chain[0].prev === 0, `(${chain[0].prev})`);
  const sup = await q(`select count(*)::int n from account_renewals r join streaming_accounts a on a.id=r.account_id where a.company_id=${C} and (r.supplier_id is null or r.total_cost < 0 or r.duration_days < 1)`);
  t('renovaciones con proveedor, costo y días válidos', sup[0].n === 0, `(${sup[0].n})`);

  console.log('— Cuentas');
  const reg = await q(`select count(*)::int n from streaming_accounts where company_id=${C} and status<>'DELETED' and registered_on <> '${today}'::date`);
  t('día de registro = hoy en todas las cuentas', reg[0].n === 0, `(${reg[0].n})`);
  const dur = await q(`select count(*)::int n from streaming_accounts where company_id=${C} and status<>'DELETED' and (cutoff_date::date - purchase_date::date) <> duration_days and not exists (select 1 from account_renewals r where r.account_id=streaming_accounts.id)`);
  t('cuentas sin renovaciones: corte = compra + días (intactas)', dur[0].n === 0, `(${dur[0].n})`);
  const sold = await q(`select count(*)::int n from streaming_sales s join streaming_accounts a on a.id=s.account_id where a.company_id=${C} and s.cost_at_sale is null`);
  t('las ventas conservan su costo registrado', sold[0].n === 0);

  console.log(`\n${ok} correctas, ${bad} con fallo`);
  await p.$disconnect();
})().catch((e) => { console.error(e.message); process.exit(1); });
