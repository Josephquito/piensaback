#!/usr/bin/env node
/**
 * Comprobación de invariantes del modelo de negocio (docs/00-modelo-de-negocio.md §3).
 * SOLO LECTURA. Uso (con las variables de .env.dev cargadas):
 *   set -a; . ./.env.dev; set +a; node scripts/invariantes.js [companyId=2]
 * Cada chequeo cuenta filas que VIOLAN la regla; lo esperado es 0.
 */
const { PrismaClient } = require('@prisma/client');
const company = Number(process.argv[2] ?? 2);
const prisma = new PrismaClient();

const VIVAS = `('ACTIVE','PAUSED','EXPIRED')`;
const CHECKS = [
  ['I-1', 'Perfil SOLD sin venta viva', `select count(*) n from account_profiles p join streaming_accounts a on a.id=p.account_id where a.company_id=$1 and a.status<>'DELETED' and p.status='SOLD' and not exists(select 1 from streaming_sales s where s.profile_id=p.id and s.status in ${VIVAS})`],
  ['I-1', 'Perfil AVAILABLE con venta viva', `select count(*) n from account_profiles p join streaming_accounts a on a.id=p.account_id where a.company_id=$1 and p.status='AVAILABLE' and exists(select 1 from streaming_sales s where s.profile_id=p.id and s.status in ${VIVAS})`],
  ['I-1', 'Perfil con 2+ ventas vivas', `select count(*) n from (select profile_id from streaming_sales where company_id=$1 and status in ${VIVAS} and profile_id is not null group by 1 having count(*)>1) t`],
  ['I-2', 'Venta PAUSED cuya cuenta está viva y activa (pausa sin cuenta caída)', `select count(*) n from streaming_sales s join streaming_accounts a on a.id=s.account_id where s.company_id=$1 and s.status='PAUSED' and a.status='ACTIVE'`],
  ['I-2', 'Venta PAUSED con otra venta viva del mismo cliente+plataforma creada después de pausarse (posible reemplazo duplicado)', `select count(*) n from streaming_sales p join streaming_sales a on a.customer_id=p.customer_id and a.platform_id=p.platform_id and a.id<>p.id and a.status in ('ACTIVE','EXPIRED') and a.created_at>coalesce(p.paused_at,p.created_at) where p.company_id=$1 and p.status='PAUSED'`],
  ['I-3', 'Venta con corte != fecha + días (sin pausa)', `select count(*) n from streaming_sales where company_id=$1 and paused_at is null and cutoff_date <> sale_date + (days_assigned||' days')::interval`],
  ['I-5', 'Venta con costo 0 en cuenta con costo > 0', `select count(*) n from streaming_sales s join streaming_accounts a on a.id=s.account_id where s.company_id=$1 and s.cost_at_sale=0 and a.total_cost>0`],
  ['I-5', 'Venta con costo mayor al precio (revisar; no siempre error)', `select count(*) n from streaming_sales where company_id=$1 and cost_at_sale>sale_price and sale_price>0`],
  ['I-3/V-01', 'Venta PAUSED con 0 días o sin días (pausa fantasma)', `select count(*) n from streaming_sales where company_id=$1 and status='PAUSED' and coalesce(paused_days_left,0)=0`],
  ['V-07', 'Venta ACTIVE con corte anterior a hoy', `select count(*) n from streaming_sales where company_id=$1 and status='ACTIVE' and cutoff_date < date_trunc('day', now() at time zone 'America/Guayaquil')`],
  ['A-01', 'Snapshot de email distinto al email actual de la cuenta', `select count(*) n from streaming_sales s join streaming_accounts a on a.id=s.account_id where s.company_id=$1 and s.account_email_snapshot<>a.email`],
  ['C-03', 'Cliente con lastPurchaseAt distinto al máximo real', `select count(*) n from customers c where company_id=$1 and exists(select 1 from streaming_sales s where s.customer_id=c.id) and last_purchase_at is distinct from (select max(sale_date) from streaming_sales s where s.customer_id=c.id)`],
  ['C-03', 'Cliente con lastPurchaseAt pero sin ventas', `select count(*) n from customers c where company_id=$1 and last_purchase_at is not null and not exists(select 1 from streaming_sales s where s.customer_id=c.id)`],
  ['I-6', 'Venta con crédito reembolsado pero crédito vacío', `select count(*) n from streaming_sales where company_id=$1 and credit_refunded and coalesce(credit_amount,0)=0`],
  ['I-8', 'Ventas CLOSED (aún sin motivo guardado: todas violan hasta crear el campo)', `select count(*) n from streaming_sales where company_id=$1 and status='CLOSED'`],
  ['I-4', 'Plataformas con stock del kardex > 2x el físico disponible', `with f as (select a.platform_id, sum((select count(*) from account_profiles p where p.account_id=a.id and p.status='AVAILABLE') * greatest(0,(a.cutoff_date::date-(now() at time zone 'America/Guayaquil')::date))) fisico from streaming_accounts a where a.company_id=$1 and a.status='ACTIVE' group by 1) select count(*) n from cost_items ci left join f on f.platform_id=ci.platform_id where ci.company_id=$1 and ci.stock > 2*coalesce(f.fisico,0) + 100`],
];

(async () => {
  const filas = [];
  for (const [inv, desc, sql] of CHECKS) {
    const r = await prisma.$queryRawUnsafe(sql, company);
    filas.push({ invariante: inv, chequeo: desc, violaciones: Number(r[0].n) });
  }
  console.log(`Empresa ${company} — ${new Date().toISOString()}`);
  console.table(filas);
  const malos = filas.filter((f) => f.violaciones > 0).length;
  console.log(`${malos} de ${filas.length} chequeos con violaciones`);
  await prisma.$disconnect();
  process.exit(malos ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
