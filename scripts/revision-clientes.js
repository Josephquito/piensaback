#!/usr/bin/env node
/**
 * Genera revision/clientes-para-revisar.txt: casos por cliente para revisar uno a uno. SOLO LECTURA.
 *   set -a; . ./.env.dev; set +a; node scripts/revision-clientes.js [companyId=2]
 * El archivo contiene datos personales (carpeta revision/ está en .gitignore).
 */
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const company = Number(process.argv[2] ?? 2);
const prisma = new PrismaClient();
const q = (sql) => prisma.$queryRawUnsafe(sql, company);
const d = (x) => (x ? new Date(x).toISOString().slice(0, 10) : '—');
const cli = (r) => `[#${r.id}] ${r.name} · ${r.contact || 'sin contacto'}`;

(async () => {
  const out = [];
  const sec = (titulo, que, comoRevisar, rows, fmt) => {
    out.push('', '='.repeat(100), `${titulo}  (${rows.length} casos)`, '='.repeat(100), `Qué pasa: ${que}`, `Cómo revisarlo: ${comoRevisar}`, '');
    rows.forEach((r, i) => out.push(`${String(i + 1).padStart(4)}. ☐ ${fmt(r)}`));
    if (!rows.length) out.push('   (ninguno)');
  };

  sec('1. PAUSADAS EN CUENTAS QUE ESTÁN ACTIVAS (pausa olvidada)',
    'La venta está PAUSED pero su cuenta está ACTIVE. La pausa solo debería existir por cuenta caída, así que probablemente el cliente no está recibiendo su tiempo.',
    'Entrar a la venta: si la cuenta funciona, reanudarla; si no, trasladar al cliente a otra cuenta.',
    await q(`select c.id,c.name,c.contact,s.id sale_id,p.name plat,s.paused_days_left dias,a.email from streaming_sales s join customers c on c.id=s.customer_id join streaming_accounts a on a.id=s.account_id join streaming_platforms p on p.id=s.platform_id where s.company_id=$1 and s.status='PAUSED' and a.status='ACTIVE' order by s.paused_at nulls last`),
    (r) => `${cli(r)} | venta ${r.sale_id} ${r.plat} | días a favor: ${r.dias ?? 0} | cuenta ${r.email}`);

  sec('2. PAUSADA + OTRA VENTA NUEVA DE LA MISMA PLATAFORMA (posible reemplazo duplicado)',
    'Cliente con una venta PAUSED y otra venta ACTIVE/EXPIRED de la misma plataforma creada después. Si fue un reemplazo hecho "vaciando y vendiendo de nuevo", la pausada debió cerrarse.',
    'Si la nueva reemplaza a la pausada: cerrar la pausada. Si son dos perfiles distintos a propósito: dejar como está.',
    await q(`select c.id,c.name,c.contact,pa.id pausada,nu.id nueva,pl.name plat,pa.paused_days_left dias,nu.status est from streaming_sales pa join streaming_sales nu on nu.customer_id=pa.customer_id and nu.platform_id=pa.platform_id and nu.id<>pa.id and nu.status in ('ACTIVE','EXPIRED') and nu.created_at>coalesce(pa.paused_at,pa.created_at) join customers c on c.id=pa.customer_id join streaming_platforms pl on pl.id=pa.platform_id where pa.company_id=$1 and pa.status='PAUSED' order by c.name`),
    (r) => `${cli(r)} | ${r.plat}: pausada ${r.pausada} (${r.dias ?? 0} días) y nueva ${r.nueva} (${r.est})`);

  sec('3. PAUSA FANTASMA: PAUSADA SIN DÍAS A FAVOR',
    'Venta PAUSED con 0 días y sin crédito: no se le debe nada, pero bloquea la reactivación de la cuenta.',
    'Cerrarla (motivo: sin días a favor) salvo que el cliente reclame lo contrario.',
    await q(`select c.id,c.name,c.contact,s.id sale_id,p.name plat,s.paused_at from streaming_sales s join customers c on c.id=s.customer_id join streaming_platforms p on p.id=s.platform_id where s.company_id=$1 and s.status='PAUSED' and coalesce(s.paused_days_left,0)=0 order by s.paused_at nulls first`),
    (r) => `${cli(r)} | venta ${r.sale_id} ${r.plat} | pausada desde ${d(r.paused_at)}`);

  sec('4. PERFIL CON DOS O MÁS VENTAS VIVAS',
    'Un mismo perfil figura vendido a varias personas a la vez (viola "un perfil, una venta viva").',
    'Decidir cuál es el cliente real del perfil; a los demás moverlos a otro perfil o cerrar su venta.',
    await q(`select p.id profile_id, a.email, pl.name plat, p.profile_no, string_agg('#'||c.id||' '||c.name||' (venta '||s.id||' '||s.status||')', ' ; ' order by s.id) clientes from streaming_sales s join account_profiles p on p.id=s.profile_id join streaming_accounts a on a.id=p.account_id join streaming_platforms pl on pl.id=a.platform_id join customers c on c.id=s.customer_id where s.company_id=$1 and s.status in ('ACTIVE','PAUSED','EXPIRED') group by p.id,a.email,pl.name,p.profile_no having count(*)>1 order by pl.name,a.email`),
    (r) => `${r.plat} · ${r.email} · perfil ${r.profile_no}: ${r.clientes}`);

  sec('5. PERFIL DISPONIBLE QUE TIENE VENTA VIVA',
    'El perfil figura AVAILABLE pero tiene una venta viva: se podría vender otra vez encima de un cliente real.',
    'Marcar el perfil como vendido (si el cliente sigue) o cerrar la venta (si ya no).',
    await q(`select c.id,c.name,c.contact,s.id sale_id,s.status,pl.name plat,a.email,p.profile_no from account_profiles p join streaming_accounts a on a.id=p.account_id join streaming_platforms pl on pl.id=a.platform_id join streaming_sales s on s.profile_id=p.id and s.status in ('ACTIVE','PAUSED','EXPIRED') join customers c on c.id=s.customer_id where a.company_id=$1 and p.status='AVAILABLE' order by pl.name,a.email`),
    (r) => `${cli(r)} | venta ${r.sale_id} ${r.status} | ${r.plat} ${r.email} perfil ${r.profile_no}`);

  sec('6. CLIENTES CON TELÉFONO REPETIDO (posibles duplicados)',
    'Dos o más clientes comparten los últimos 9 dígitos del teléfono.',
    'Unificar en un solo cliente (mover las ventas al que corresponda) o confirmar que son personas distintas. No se unen solos.',
    await q(`select right(regexp_replace(contact,'\\D','','g'),9) k, count(*) n, string_agg('#'||id||' '||name||' ('||(select count(*) from streaming_sales s where s.customer_id=customers.id)||' ventas)', ' ; ' order by id) clientes from customers where company_id=$1 and length(regexp_replace(contact,'\\D','','g'))>=9 group by 1 having count(*)>1 order by n desc`),
    (r) => `teléfono …${r.k}: ${r.clientes}`);

  sec('7. TELÉFONOS RAROS (sin formato +593 reconocible)',
    'El contacto no se pudo llevar a +593…: es de otro país, tiene texto, es muy corto o tiene varios números. No se puede enlazar con WhatsApp hasta corregirlo.',
    'Corregir a +<país><número> o confirmar que es de otro país.',
    await q(`select id,name,contact from customers where company_id=$1 and contact !~ '^\\+593[0-9]{9}$' and contact not like '%@%' and contact <> '' and exists(select 1 from streaming_sales s where s.customer_id=customers.id) order by id`),
    (r) => cli(r));

  sec('8. CLIENTES CON VENTAS PERO SIN TELÉFONO',
    'No se pueden enlazar con el espejo de WhatsApp ni contactar.',
    'Completar el contacto.',
    await q(`select id,name,contact from customers where company_id=$1 and btrim(contact)='' and exists(select 1 from streaming_sales s where s.customer_id=customers.id)`),
    (r) => cli(r));

  sec('9. "ÚLTIMA COMPRA" SIN NINGUNA VENTA',
    'El cliente tiene fecha de última compra pero no tiene ventas (se borraron o hubo un error). NO se tocó para no perder el dato.',
    'Si es un cliente real que compró antes del sistema, dejarlo; si no, limpiar la fecha.',
    await q(`select id,name,contact,last_purchase_at from customers c where company_id=$1 and last_purchase_at is not null and not exists(select 1 from streaming_sales s where s.customer_id=c.id) order by last_purchase_at desc`),
    (r) => `${cli(r)} | última compra registrada: ${d(r.last_purchase_at)}`);

  sec('10. CLIENTES CON SALDO A FAVOR',
    'Tienen saldo (crédito) que aún no puede usarse en una compra: hay que contactarlos o descontarlo manualmente.',
    'Aplicar el saldo en su próxima compra o devolverlo.',
    await q(`select id,name,contact,balance from customers where company_id=$1 and coalesce(balance,0)<>0 order by balance desc`),
    (r) => `${cli(r)} | saldo $${Number(r.balance).toFixed(2)}`);

  sec('11. CRÉDITO PENDIENTE EN VENTAS (sin reembolsar a saldo)',
    'Ventas pausadas con crédito calculado y sin acreditar al cliente.',
    'Acreditar a saldo o reanudar el servicio.',
    await q(`select c.id,c.name,c.contact,s.id sale_id,s.credit_amount,s.status from streaming_sales s join customers c on c.id=s.customer_id where s.company_id=$1 and coalesce(s.credit_amount,0)>0 and not s.credit_refunded order by s.credit_amount desc`),
    (r) => `${cli(r)} | venta ${r.sale_id} ${r.status} | crédito pendiente $${Number(r.credit_amount).toFixed(2)}`);

  sec('12. VENTAS CON COSTO 0 EN CUENTAS QUE SÍ COSTARON (utilidad inflada)',
    'La cuenta tuvo costo pero la venta quedó con costo 0 por el error del kardex. Se corrige al reconstruir el kardex.',
    'No requiere acción tuya ahora; queda como lista de ventas afectadas.',
    await q(`select c.id,c.name,c.contact,s.id sale_id,s.sale_price,a.total_cost from streaming_sales s join streaming_accounts a on a.id=s.account_id join customers c on c.id=s.customer_id where s.company_id=$1 and s.cost_at_sale=0 and a.total_cost>0 order by s.id`),
    (r) => `${cli(r)} | venta ${r.sale_id} precio $${Number(r.sale_price).toFixed(2)} | cuenta costó $${Number(r.total_cost).toFixed(2)}`);

  const head = [`REVISIÓN DE CLIENTES — empresa ${company} — generado ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    'Fuente: rama de desarrollo de la BD (copia de producción). Marca ☐ → ☑ a mano al ir revisando. Contiene datos personales: no compartir.',
    'Cuando termines una sección, corrígelo desde la intranet (en producción) o dime y lo hacemos con un script con simulación previa.'];
  const dir = path.join(__dirname, '../revision'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'clientes-para-revisar.txt');
  fs.writeFileSync(file, [...head, ...out].join('\n') + '\n');
  console.log('Generado:', file);
  console.log(out.filter((l) => /casos\)$/.test(l)).join('\n'));
  await prisma.$disconnect();
})();
