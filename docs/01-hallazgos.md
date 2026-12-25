# Hallazgos de la auditoría

Severidad: **CRÍTICO** (dinero/stock incorrecto o pérdida de datos) · **ALTO** (estado inconsistente que afecta clientes u operaciones) · **MEDIO** · **BAJO**.
Estado: `pendiente` · `en curso` · `corregido` · `descartado`. Avance del módulo clientes: C-01, C-03, C-04, C-05, C-06, C-07 **corregidos en la rama** (ver `CHANGELOG.md`); C-02 (saldo utilizable) se trabaja junto con ventas.
Cifras: empresa 2 "Jotavix", datos reales al 2026-12-16 (solo lectura).

## Resumen
| Módulo | Crítico | Alto | Medio | Bajo |
|---|---|---|---|---|
| Kardex y costos (K) | 3 | 2 | 5 | 0 |
| Ventas (V) | 0 | 5 | 6 | 1 |
| Cuentas y reemplazos (A) | 0 | 3 | 5 | 1 |
| Clientes y saldos (C) | 0 | 2 | 4 | 1 |
| Reportes y campañas (R) | 0 | 1 | 3 | 1 |
| Plataforma y seguridad (S) | 1 | 2 | 4 | 1 |

---
## K — Kardex y costos

**K-01 · CRÍTICO · El stock no decae con el tiempo.** El kardex suma `perfiles × días` al comprar, pero los días que pasan sin venderse nunca se dan de baja (ni al vencer la cuenta ni a diario). El stock solo crece. *Evidencia:* stock del kardex vs perfiles disponibles × días restantes de cuentas activas: Max 19.658 vs ~2.240, Vix 17.716 vs ~1.911, Canva 24.467 vs ~10.044, Crunchyroll 11.744 vs ~90, Deezer 10.830 vs ~197. *(El físico se calculó solo con perfiles AVAILABLE; la cola no vendida de perfiles vendidos añade poco. Confirmar con reconciliación completa en la fase del kardex.)* *Corrección:* ver decisión 4.1 del modelo de negocio.

**K-02 · CRÍTICO (corregido tras aclaración del dueño) · Costos en 0: hay que separar los legítimos de los erróneos.** 1.145 de 6.627 ventas tienen `costAtSale = 0`. **625 son legítimas**: la cuenta realmente costó 0 (hay 149 cuentas con costo 0, 77 activas: autopay que tras el primer mes es gratis, u ofertas; Max y Vix son 100 % gratis, Deezer 74 %). **520 son sospechosas**: la cuenta sí tiene costo y la venta quedó en 0 porque el costo promedio de la plataforma estaba diluido por K-01 o fue pisado por K-03. Por eso el costo promedio casi 0 de Max y Vix **no es** un error por sí solo; el error es el **stock inflado** (K-01) y las 520 ventas. Los reportes de utilidad están sobrestimados en esas 520.

**K-03 · CRÍTICO · La corrección de costo pisa el promedio de toda la plataforma.** `registerCostCorrection` (usado por `correctCost`) pone `avgCost` de la **plataforma completa** igual al costo diario de **una sola cuenta**. Destruye el promedio ponderado de todas las demás. Además recalcula `dailyCost/costAtSale` solo de ventas `ACTIVE/PAUSED` (las históricas cerradas conservan el costo viejo).

**K-04 · ALTO · Condiciones de carrera.** `registerIn/Out/AdjustOut` leen `stock/avgCost`, calculan en JS y escriben, sin bloqueo (`SELECT … FOR UPDATE`) ni incrementos atómicos. Dos ventas simultáneas de la misma plataforma pueden perder una actualización de stock. *(Riesgo mayor al subir de 1 a varios usuarios.)*

**K-05 · ALTO · [corregido en cuentas, 2026-12-20] Compra y renovación de cuenta cuentan distinto.** `create` registra `perfiles × díasRestantes`; `renew` registra `perfiles × durationDays` completos y **no da de baja** los días que le quedaban a la cuenta antes. Renovar antes de vencer duplica inventario.

**K-06 · MEDIO · Costo 0 al entrar con stock ≤ 0.** En `registerIn`, si `newStock <= 0` el promedio se fija en 0; las ventas que vengan después salen a costo 0.

**K-07 · MEDIO · Stock negativo permitido en ventas.** `PROFILE_SALE` puede dejar stock negativo; combinado con K-06 genera costos en 0.

**K-08 · MEDIO · `addProfile` entra a costo 0** y diluye el promedio; `removeProfile` saca a promedio, no al costo real de esa cuenta.

**K-09 · MEDIO · `sale.update` cambia `daysAssigned`/`costAtSale` sin mover el kardex.**

**K-10 · MEDIO · Traslado:** devuelve (IN) a `dailyCost` de la venta pero saca (OUT) a promedio actual; el costo de la venta no se reclasifica al de la cuenta destino.

---
## V — Ventas

**V-01 · ALTO · "Pausas fantasma".** De 560 ventas `PAUSED`, 307 tienen 0 días y crédito 0; 229 llevan más de 90 días pausadas. Las genera el cron de cuentas (`pauseSalesOfExpiredAccounts`) sobre ventas que **ya estaban vencidas**, y nada las limpia después.

**V-02 · ALTO · `reactivate` de cuenta falla** con `La venta N no tiene días restantes` si cualquier venta pausada tiene `pausedDaysLeft = 0` (consecuencia de V-01; el chequeo `!pausedDaysLeft` trata 0 como vacío). Bloquea reactivar la cuenta.

**V-03 · ALTO · Venta pausada que quedó duplicada por su reemplazo.** *(Aclaración del dueño: un cliente PUEDE tener varias ventas de la misma plataforma; eso no es el error.)* El error es cuando a un cliente se le reemplaza el perfil con "vaciar + nueva venta" y la venta pausada de la cuenta caída **no se cierra ni se traslada**: queda pausada además de la nueva. Señal en datos: 156 clientes (363 pares) con una venta `PAUSED` y otra `ACTIVE/EXPIRED` de la misma plataforma; una parte puede ser legítima (segundo perfil). **Hay que revisarlos caso por caso** con esta pista: venta pausada cuya cuenta está `INACTIVE/EXPIRED/DELETED` y venta nueva creada después de la pausa. Los 42 casos de dos ventas `ACTIVE` de la misma plataforma son normales si son perfiles distintos.

**V-04 · ALTO · Integridad perfil↔venta.** 110 perfiles `AVAILABLE` con una venta viva y 310 perfiles con 2+ ventas vivas. Otro síntoma de V-03 y de flujos que liberan el perfil sin cerrar la venta.

**V-05 · ALTO · La renovación no suma días ni enlaza.** Regla del dueño: renovar suma los días al vencimiento actual. `renew` toma `saleDate` del usuario; no calcula `max(corte actual, hoy) + días` ni guarda de qué venta viene. Los datos lo muestran: la nueva venta se registra entre −30 y +90 días respecto del vencimiento. No existe campo de enlace (`renewedFromSaleId`), y `CLOSED` mezcla renovada, vaciada, reembolsada y cuenta eliminada.

**V-06 · MEDIO · Tres reglas distintas de reanudación.** `resume` y `reactivate` ponen `corte = hoy + diasPausados`; `renew` de cuenta conserva el corte original. Mismo cliente, distintos días según la ruta. Además `daysAssigned`/`saleDate` no se actualizan (159 ventas con `corte ≠ fecha + días`).

**V-07 · MEDIO · Dos crons a la misma hora sin orden** (ventas y cuentas, 05:00 UTC). Resultado distinto según cuál corra primero (venta EXPIRED vs PAUSED con 0 días). Con más de una instancia del servidor (p. ej. Render con escalado) cada cron correría duplicado.

**V-08 · MEDIO · `markExpiredSales` borra `renewalStatus = SENT`** al poner `PENDING`. Solo hay 2 `SENT` en ~7.800 ventas: el seguimiento de "ya se avisó" no funciona.

**V-09 · MEDIO · Vaciar una venta `PAUSED` borra el crédito** (`creditAmount = null`) sin reembolsar ni dejar registro.

**V-10 · MEDIO · `transfer` solo acepta ventas `ACTIVE/PAUSED`**; una `EXPIRED` no se puede trasladar. No deja registro del traslado (solo kardex); el email/perfil anterior se sobrescribe. 1.055 traslados sin historial ni motivo.

**V-11 · MEDIO · `sale.update` no recalcula estado** si cambia la fecha; no actualiza `lastPurchaseAt` al cambiar cliente/fecha; con venta `PAUSED` recalcula un corte sin sentido.

**V-12 · BAJO · `today` viene del header `x-user-date`** del navegador (si falta, fecha UTC del servidor). Un reloj o zona incorrectos cambian días restantes, créditos y estados.

---
## A — Cuentas y reemplazos

**A-01 · ALTO · Snapshot desactualizado.** `replaceCredentials` y `replaceFromInventory` no actualizan `accountEmailSnapshot` de las ventas. *Evidencia:* 584 ventas con email distinto al de la cuenta actual.

**A-02 · ALTO · *(CORREGIDO 2026-12-22: solo queda el reemplazo de credenciales; "con costo" y "desde inventario" se eliminaron y pasan al módulo de perfiles)* El reemplazo de cuenta no refleja la práctica real.** Los casos reales son cuatro (reposición gratis, reembolso, pérdida sin garantía, compra de otra cuenta; ver modelo §2.2) y **en la práctica no se usa ninguna función**: se elimina la cuenta caída y se registra la nueva como compra, sin registrar la pérdida ni el motivo ni el reembolso. El código tiene tres rutas: `CREDENTIALS` (solo cambia credenciales; no extiende días), `PAID` (resta saldo al proveedor y registra un nuevo costo), `FROM_INVENTORY` (mueve ventas a otra cuenta). No existe "cambio gratis con X días nuevos". Solo hay 21 reemplazos registrados (todos `CREDENTIALS`, sin ninguna nota), mientras hay 1.055 traslados.

**A-03 · ALTO · `replaceFromInventory` solo migra ventas `ACTIVE`.** Las `PAUSED`/`EXPIRED` quedan apuntando a la cuenta inactiva y su perfil queda `BLOCKED`. El kardex se ajusta con fórmulas que no cuadran con lo movido.

**A-04 · MEDIO · [corregido 2026-12-20] Renovar una cuenta aún vigente** reinicia el corte desde la nueva fecha (se pierden los días que quedaban) y no da de baja su stock (ver K-05).

**A-05 · ~~MEDIO~~ · DECIDIDO Y RESUELTO (2026-12-19) — el reciclaje se mantiene, con trazabilidad** (`account_reactivation_history`, bloqueo si hay ventas vigentes). Descripción original: Cuenta eliminada se "recicla" con el mismo `id` al recomprarla; se mezcla historial y snapshots, y existe el parche de renombrar emails a `__deleted_<id>__…`.

**A-06 · MEDIO · `addProfile` cambia el costo diario por perfil** de la cuenta (el divisor sube) pero no el de ventas ya hechas ni el kardex coherentemente.

**A-07 · MEDIO · No se guarda el motivo** de inactivar/pausar una cuenta (falla, vencimiento, decisión). Imposible medir calidad de proveedor/producto.

**A-08 · MEDIO · `findAll` de cuentas** limita a 100 por defecto; la empresa tiene 1.461.

**A-09 · ~~BAJO~~ · RESUELTO (2026-12-19) — el back calcula el corte y ya no recibe `cutoffDate`.** Original: Validar que `cutoffDate` del DTO (en `create`) concuerde con `purchaseDate + durationDays`; hoy se acepta cualquiera.

---
## C — Clientes y saldos

**C-01 · ALTO · [corregido] "Cliente activo" mal definido.** La lista cuenta `ACTIVE+PAUSED+EXPIRED` como activa (las vencidas no deberían contar); el historial solo `ACTIVE` (las pausadas por cuenta caída sí deberían, como "en reposición"). 543 clientes sin servicio aparecen como activos y el contador contradice al estado.

**C-02 · ALTO · El saldo del cliente no se puede gastar.** `balance` solo aumenta por reembolso; ninguna compra lo descuenta. Hay $43,47 acumulados y $264,14 en créditos de ventas pausadas sin reembolsar. Falta además registrar "pagó de más" (diferencia de transferencia) y un libro de movimientos del saldo.

**C-03 · MEDIO · [corregido] `lastPurchaseAt` poco fiable:** se sobrescribe con la última venta registrada (no el máximo), no se actualiza al editar/borrar; 66 distintos del máximo real y 178 con fecha sin ventas.

**C-04 · MEDIO · [corregido] `getHistory`:** `totalSpent` incluye reembolsadas/pausadas y, con filtro de estado, mezcla un total filtrado con un conteo sin filtrar.

**C-05 · MEDIO · [corregido] Teléfono sin normalizar** (13.805 `+593…`, 716 otros países, 340 `593…`, 77 raros; 3 duplicados dentro de la empresa; 738 teléfonos con ventas en más de una empresa).

**C-06 · MEDIO · [corregido] Nombres genéricos "Cliente N"** (decisión del dueño: se mantienen; el nombre de WhatsApp va en el campo nuevo opcional `whatsappName`, 898 rellenados en la rama desde la nota del bot). `createFromBot` numeraba sin bloqueo (carrera) y ahora usa una cola; ver CHANGELOG.

**C-07 · BAJO · [corregido] `BOT_COMPANY_ID`** en el `.env` local vale 1 (empresa de prueba). Verificar producción.

---
## R — Reportes y campañas

**R-01 · ALTO · Ingresos y utilidad no confiables.** El reporte filtra por defecto `ACTIVE` (deja fuera renovaciones cerradas), suma ventas reembolsadas/pausadas a precio completo y usa costo 0 (K-02). 61 ventas con precio 0 (obsequios legítimos, pero no están marcados como tales) y 71 con costo mayor al precio (a revisar).

**R-02 · MEDIO · Fechas en UTC** (`DATE(sale_date)`, rangos `T00:00Z`) mientras el negocio opera en Ecuador (UTC−5): las ventas de la noche cambian de día.

**R-03 · MEDIO · Campañas:** `markResponded` compara el teléfono como cadena exacta; `onSaleCreated` marca compra a cualquier contacto `RESPONDED` sin ventana de tiempo; contadores con N+1 consultas.

**R-04 · MEDIO · Sin reporte** de renovación, retención, pérdidas por caídas ni por proveedor.

**R-05 · BAJO · `getCounts`** hace 5 consultas por campaña.

---
## S — Plataforma y seguridad

**S-01 · CRÍTICO · No hay pruebas automáticas.** 0 archivos `*.spec.ts`; solo un e2e vacío. Toda la contabilidad se modifica sin red de seguridad.

**S-02 · ALTO · Borrado de empresa en cascada.** `company.delete` elimina en cascada clientes, ventas, cuentas, kardex… Sin respaldo ni confirmación fuerte en el servidor.

**S-03 · MEDIO · Sin límite de intentos de login** ni bloqueo; token válido 7 días y no revocable.

**S-04 · MEDIO · CORS con orígenes fijos en el código**; `BotApiKeyGuard` compara la clave con `!==` (no constante).

**S-05 · MEDIO · Sin transacciones/ids de operación idempotentes** en ventas y renovaciones: un doble clic o reintento puede crear dos ventas.

**S-06 · MEDIO · Credenciales de cuentas en texto plano** (necesario para operar; debe protegerse el acceso y los logs).

**S-07 · ALTO · No existe bitácora.** El dueño exige que todo deje rastro (qué, quién, cuándo, antes/después) y que se pueda deducir un reemplazo o traslado aunque no se usen los métodos oficiales. Hoy solo hay `replacedByUserId` en reemplazos; ventas, traslados, pausas, cierres y borrados de cuentas no dejan registro, y `CLOSED` no guarda motivo (V-05).

**S-08 · ~~BAJO~~ · RESUELTO (2026-12-19) — `adjustBalance` de proveedor** (el saldo de proveedor se eliminó por completo) usaba `Number` (coma flotante) en lugar de `Decimal`.

---
## Datos huérfanos / incompletos (para limpiar después)
- 307 ventas pausadas con 0 días y crédito 0 (V-01).
- 156 clientes con venta `PAUSED` más otra viva en la misma plataforma (V-03).
- 110 perfiles `AVAILABLE` con venta viva; 310 perfiles con 2+ ventas vivas (V-04).
- 39 ventas sin perfil (perfil borrado); 584 snapshots desactualizados (A-01).
- 1.145 ventas con costo 0 (K-02); 61 con precio 0; 71 con costo > precio.
- 15 ventas `ACTIVE` y 9 cuentas `ACTIVE` con corte ya pasado (el cron de hoy aún no corrió; revisar si se repite).
- 178 clientes con `lastPurchaseAt` sin ventas; 66 con fecha distinta al máximo.
- Saldos: clientes $43,47; créditos pendientes $264,14; proveedores −$11.876,80 (consumo sin pagar, sin registro de pagos).
