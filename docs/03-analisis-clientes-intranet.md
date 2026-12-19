# Análisis de la base de la intranet (para seguimiento de clientes)

Fecha: 2026-12-16. Solo lectura sobre la BD y el código de `piensa3ro/back`. No se modificó nada ahí.
Cifras de la empresa **2 "Jotavix"** (la real). La empresa 1 "Prueba no tocar" (6.624 clientes, 1.215 ventas) es de prueba y la 5 está vacía.

## 1. Qué hay

| Dato | Cantidad |
|---|---|
| Clientes (Jotavix) | 8.314: 6.537 sin compras (prospectos), 1.777 con ventas |
| Ventas | 6.626 (abr-2025 → hoy); casi todo desde mar-2026 (~600-780/mes) |
| Ventas por estado | CLOSED 4.233 · EXPIRED 1.040 · ACTIVE 793 · PAUSED 560 |
| Cuentas | 1.461 (ACTIVE 399, EXPIRED 543, INACTIVE 34, DELETED 485) |
| Traslados de perfil (kardex) | ~1.055 (afectan a 486 clientes) |
| Reemplazos registrados | 21, todos `CREDENTIALS`, sin ninguna nota |
| Ticket promedio | ~$3.5-3.9; 30 días es el plazo dominante |

Modelo: `Customer` → `StreamingSale` (una fila por cada compra **y por cada renovación**) → `AccountProfile` → `StreamingAccount` → `Supplier`. Movimientos de costo en `KardexMovement` (con `saleId` solo en los OUT).

## 2. Reportes por cliente que SÍ se pueden sacar hoy

| Reporte | Cómo | Confiabilidad |
|---|---|---|
| Cuentas activas | ventas `ACTIVE` del cliente (agrupar por plataforma) | Buena. **No usar** el "ACTIVE" de la intranet (ver §3.1) |
| Total gastado | `sum(sale_price)` de todas sus ventas | Aproximada: no resta reembolsos ni créditos, y hay 61 ventas con precio 0 |
| Número de compras | `count(*)` de ventas | Cuenta compras + renovaciones juntas |
| Última compra | `max(sale_date)` | Buena. El campo `last_purchase_at` está mal en 244 clientes: no usarlo |
| Próximos vencimientos | ventas `ACTIVE` ordenadas por `cutoff_date` | Buena (hoy: 84 vencen en 3 días, 154 en 7) |
| Plataformas que compra / ticket / utilidad | agrupar por `platform_id` (`cost_at_sale` da la utilidad) | Buena |
| Antigüedad / frecuencia | primera y última venta, intervalo entre compras | Buena |
| Recencia (para segmentar) | días desde `max(sale_date)` | Buena |
| Traslados que sufrió el cliente | `kardex_movements` con `ref_type=PROFILE_TRANSFER`, `type=OUT`, `sale_id` | Parcial (ver §3.4) |
| Créditos/saldo | `customers.balance` (28 clientes con saldo), ventas pausadas con `credit_amount` | Parcial: el saldo nunca se gasta |

Distribución real (Jotavix): 585 clientes con venta ACTIVE, 543 solo PAUSED/EXPIRED, 649 todo CLOSED, 6.537 prospectos. Por recencia: 397 compraron en <30 d, 427 en 30-90 d, 429 en 90-180 d, 524 hace >180 d. 1.384 clientes (de toda la base) compraron 2+ veces, 124 compraron 10+.

## 3. Lo que NO se puede saber hoy (huecos de diseño)

### 3.1 "Renovó / no renovó"
La renovación crea una **venta nueva** y cierra la anterior; no hay campo que las enlace. Y `CLOSED` significa a la vez "renovada", "vaciada", "reembolsada" o "cuenta eliminada".
Medido por inferencia (mismo cliente + misma plataforma, nueva venta entre -7 y +15 días del vencimiento): solo ~40 % de las ventas vencidas "se renuevan"; pero la fecha de la nueva venta cae entre **-30 y +90 días** del vencimiento (el dueño registra tarde o adelantado) y solo ~28 % repite perfil, así que **cualquier regla de ventana da cifras distintas**. No es una métrica confiable todavía.

### 3.2 "Se le hizo reemplazo"
`account_replacement_history` guarda por **cuenta**, no por cliente, y solo hay 21 de tipo credenciales. Las otras dos formas (pagado, desde inventario) nunca se usaron. El mecanismo real es **trasladar el perfil a otra cuenta** (1.055 veces) y eso **no deja historial propio**: la venta se sobrescribe (`accountId`, `profileId`, email) y solo queda rastro en kardex. No se registra el **motivo** (falla, cuenta caída, pedido del cliente) ni cuándo avisó el cliente.

### 3.3 Calidad de producto
No hay campo de incidencias/quejas/garantías. Lo único que se puede usar como indicio:
- Traslados por venta y plataforma: Paramount 35 %, Disney 28 %, Deezer 28 %, Crunchyroll 18 %, ChatGPT 17 %, Netflix 16 %, Max 12 %, Prime 10 %, Flujotv 1,6 %.
- Traslados por proveedor y por cuenta (347 cuentas originaron traslados, hasta 12 cada una).
- Pausas del sistema cuando una cuenta vence/inactiva.
Advertencia: un traslado **no** prueba que haya fallado (puede ser reorganización de inventario). Hay que registrar el motivo para que sea métrica real.

### 3.4 Funnel de WhatsApp → compra
El cliente de la intranet (nombre "Cliente N") no tiene fecha del primer mensaje ni conversación. `customers.source` es WHATSAPP en el 90 % (valor por defecto, sin información). Los clientes creados por el bot viejo (1.261) dejaron de crearse el **2026-07-05**: desde entonces los leads nuevos no llegan solos a la intranet (solo ~30 clientes manuales/mes). Nuestro sistema sí guarda el primer mensaje, pero solo desde que se conectó.

## 4. Errores y riesgos encontrados (por prioridad)

1. **Pausas "fantasma" (alto).** 560 ventas PAUSED; **307 con 0 días y crédito 0**, y 229 llevan >90 días pausadas. Las genera el cron de cuentas vencidas cuando la venta ya estaba vencida. Efectos: la intranet las cuenta como clientes "activos"; y `reactivate` de una cuenta **lanza error** si alguna venta pausada tiene 0 días (`!pausedDaysLeft`), bloqueando la reactivación.
2. **"Cliente ACTIVO" mal definido (alto).** `findAll`/`findOne` cuentan ACTIVE+PAUSED+EXPIRED como activas; `getHistory` cuenta solo ACTIVE. Resultado: 543 clientes que ya no tienen servicio aparecen como activos y el contador `activeSales` contradice al estado.
3. **Dos crons a la misma hora sin orden (medio).** Ventas y cuentas corren a las 05:00 UTC por separado: si la venta y la cuenta vencen el mismo día, queda EXPIRED o PAUSED(0 días) según quién corra primero. Además `markExpiredSales` pone `renewalStatus=PENDING` y **borra** el `SENT` si ya se había avisado (de hecho solo hay 2 `SENT` en 7.800: la función de "aviso enviado" no se usa).
4. **Tres reglas distintas para reanudar (medio).** `resume` y `reactivate` recalculan `cutoff = hoy + díasPausados`; la **renovación de cuenta** conserva el `cutoff` original. El mismo cliente recibe distintos días según la ruta. Además `daysAssigned`/`saleDate` no se actualizan, así que `cutoff - saleDate` deja de coincidir (159 ventas).
5. **Snapshots desactualizados (medio).** `replaceCredentials` y `replaceFromInventory` no actualizan `accountEmailSnapshot`: 584 ventas muestran un email viejo. `replaceFromInventory` además solo migra ventas ACTIVE (PAUSED/EXPIRED quedan en la cuenta inactiva).
6. **`lastPurchaseAt` poco fiable (medio).** Se sobrescribe con la fecha de la última venta registrada (no con el máximo), no se actualiza al editar/borrar, y 178 clientes tienen fecha sin ventas, 66 no coinciden.
7. **Total gastado/ingresos (medio).** `getHistory` suma `salePrice` incluyendo reembolsadas y pausadas, y con filtro de estado mezcla totales filtrados con conteo sin filtrar. El reporte de ventas filtra por defecto solo ACTIVE (omite renovaciones cerradas). 61 ventas con precio 0 y 71 con costo > precio.
8. **Saldo del cliente (bajo).** `balance` solo aumenta con reembolsos; nunca se descuenta en una compra. 28 clientes con saldo sin forma de usarlo.
9. **Renovar una venta aún vigente (bajo/por confirmar).** Cierra la anterior sin devolver al kardex los días no usados; el cliente puede perder esos días si la nueva venta empieza hoy.
10. **Datos de contacto (medio para el chat).** `contact` sin normalizar (13.805 `+593…`, 716 otros países, 340 `593…` sin `+`, 77 raros); nombres genéricos "Cliente N" en el 99,8 % (el nombre real del cliente quedó en `notes` en los del bot); 3 clientes con teléfono repetido dentro de Jotavix; 738 teléfonos con ventas en más de una empresa (prueba y real).
11. **`BOT_COMPANY_ID=1` en el `.env` local** apunta a la empresa de prueba; los clientes del bot en producción están en la 2, así que producción debe tener otro valor. Conviene confirmarlo.
12. Pausa manual y pausa por falla de cuenta son indistinguibles (sin motivo).

## 5. Cruce con nuestro sistema de chats
Con los últimos 9 dígitos del teléfono, **1.687 de 1.777 compradores (95 %)** y 6.535 de 6.537 prospectos ya existen como contactos en el agente (8.349 contactos). Cruzar por teléfono funciona; solo hace falta normalizar y desambiguar la empresa.

## 6. Cimientos recomendados (orden sugerido)

**A. Sin tocar la BD de la intranet (rápido)**
1. Un endpoint de solo lectura "ficha del cliente" (por empresa + teléfono) con las métricas del §2 y las definiciones corregidas: activo real = venta ACTIVE; "en riesgo" = ACTIVE con vencimiento ≤7 días; pausado/ vencido separados.
2. Reglas de negocio explícitas y compartidas (qué es cliente activo, perdido, recuperado, cliente de valor).

**B. Cambios pequeños en la intranet (los que más rinden)**
3. `renewedFromSaleId` en `StreamingSale` (+ llenarlo en `renew()`), con script que reconstruya el histórico por inferencia.
4. Tabla `SaleEvent` (venta, tipo: TRASLADO | REEMPLAZO | PAUSA | REANUDA | REEMBOLSO | CIERRE, motivo, de/a cuenta, fecha, usuario) y registrar traslados y pausas ahí. Con el motivo se obtiene calidad real por plataforma/proveedor.
5. `closeReason` en `CLOSED` (RENOVADA / VACIADA / REEMBOLSADA / CUENTA_ELIMINADA) y `pauseReason` (MANUAL / CUENTA_VENCIDA / CUENTA_INACTIVA).
6. Arreglos del §4 (1, 2, 3, 5, 6), idealmente con una limpieza de las pausas fantasma.

**C. Seguimiento desde WhatsApp (nuestro sistema)**
7. Vincular `Contacto` ↔ `Customer` (empresa 2, últimos 9 dígitos) y guardar `customerId`.
8. Etapas del embudo por contacto: primer mensaje → pide precio → recibe pago → compra (venta creada) → renovación → recompra. Hoy el primer mensaje y las consultas ya se guardan; falta la marca de compra (se obtiene al cruzar con la venta).
9. Registrar el aviso de renovación enviado (`renewalStatus=SENT`) desde el agente y las quejas/incidencias como eventos.

## 7. Qué necesito de ti para seguir
- ¿Un "reemplazo" para ti es siempre trasladar el perfil a otra cuenta, o también cambiar credenciales? ¿Y cuántos traslados son por falla frente a reorganización?
- ¿El plazo en que se registra una renovación (-30 a +90 días) es normal en tu operación? Define cómo medir "renovó".
- Confirmar el valor de `BOT_COMPANY_ID` en producción.
- Luz verde para tocar el back antiguo (añadir campos/tabla de eventos). No lo he modificado.
