# Módulo: cuentas (`src/streaming-account`)

Compra y mantenimiento de las cuentas que se revenden: alta, edición, renovación, reemplazos, inactivar/reactivar, perfiles, corrección de costo y eliminación.

## Modelo
`StreamingAccount`: plataforma, proveedor, `email/password`, `profilesTotal`, `durationDays`, `purchaseDate`, `cutoffDate` (= compra + días), `totalCost`, `status` (`ACTIVE`, `EXPIRED`, `INACTIVE`, `DELETED`). Sus perfiles (`AccountProfile`): `AVAILABLE`, `SOLD`, `BLOCKED`.
Costo diario por perfil = `totalCost / profilesTotal / durationDays` (`calcDailyCost`).

## Funciones
### `streaming-accounts.service.ts`
| Función | Qué hace | Efectos | Hallazgos |
|---|---|---|---|
| `create` | **Compra de una cuenta** (ver sección abajo): el back calcula el corte; **recicla** una `DELETED` con mismo email/plataforma dejando historial; crea perfiles `AVAILABLE` | kardex **IN** = `perfiles × díasRestantes` (si > 0). Ya no toca saldos | K-05 (kardex), A-05 y A-09 resueltos |
| `findAll / findOne / findAllProfiles` | Consultas con perfiles y última venta | lectura (devuelve contraseñas) | A-08 |
| helpers (`calcDailyCost`, `daysRemainingByDate`, `isExpired`, …) | cálculos de fechas/costos | — | V-12 |

### Compra de una cuenta (`create`) — CORREGIDO (2026-12-19)
`POST /streaming-accounts`. Una transacción; viajes a la base: 9 (nueva) y 11 (reciclada), de los que unos 5 son del kardex.

**Período.** El front manda **`periodMonths`** (meses de calendario) **o** **`durationDays`** (días exactos), nunca los dos ni ninguno (400). El back calcula `cutoffDate` y **ya no acepta** el que mande el cliente (se rechaza el campo).
- Meses: 16‑feb + 1 mes = 16‑mar; 31‑ene + 1 mes = 28‑feb (se ajusta al último día del mes destino).
- Días exactos: 16‑feb + 180 días = 15‑ago (≠ 6 meses = 16‑ago).
- `durationDays` guardado = días **reales** entre compra y corte (1 mes desde febrero = 28), así el costo diario `total ÷ perfiles ÷ días` es el real.
- Fechas sin hora (medianoche UTC). Fecha inválida (`2026-02-31`) → 400. Período absurdo (año > 9999) → 400.

**Sin validaciones de más, a propósito:** sin tope de perfiles (hasta 500+), días, ni largo de email/clave/notas; el "email" puede ser un usuario. Solo se exige no vacío; costo ≥ 0 (0 vale: autopay/oferta) y < 100.000.000.

**Qué hace, en orden**
1. Valida que plataforma y proveedor sean de la empresa (404 si no) y busca una cuenta con el mismo email en esa plataforma (una sola consulta).
2. Si existe y **no** está eliminada (activa, vencida o inactiva) → 400 "Ya existe una cuenta…".
3. Si existe y está **eliminada** → **se recicla** (mismo `id`), solo si no tiene ventas `ACTIVE`/`PAUSED` (si las tiene → 400). Se actualiza todo (proveedor, clave, perfiles, fechas, costo, notas, estado) y **se guarda el historial** en `account_reactivation_history` (proveedor, fechas, costo y perfiles de antes y de ahora, quién la reactivó y cuándo; `deleted_at` es aproximado: la última modificación antes de reciclar). Los perfiles se ajustan (se agregan continuando la numeración o se quitan los de mayor número) y quedan todos `AVAILABLE`.
4. Si no existe → se crea con sus perfiles `AVAILABLE` numerados `1..N` (cuenta + perfiles en una sola sentencia).
5. Kardex: entrada `ACCOUNT_PURCHASE` de `perfiles × díasRestantes` al costo diario, **solo si quedan días** (si vence hoy o ya venció, nada). Estado inicial: vence hoy → `ACTIVE`; ya venció → `EXPIRED`.
6. Devuelve la cuenta con la misma forma que `ACCOUNT_SELECT`.

**Concurrencia.** Dos compras simultáneas del mismo email: una gana y las otras reciben 400 (nunca 500); dos reciclajes simultáneos: uno gana (bloqueo de fila + `status = 'DELETED'` en la propia sentencia). La transacción tiene 15 s de tope (antes 5 s por defecto) para aguantar picos de latencia.

**Consultar el historial:** `GET /streaming-accounts/:id/reactivations` → lista (la más reciente primero) con `previous`, `current`, `daysInactive` (días entre el corte anterior y la nueva compra), `deletedAt`, `reactivatedAt`, `reactivatedByUserId`. **Falta mostrarlo en el front** (drawer de cuenta; se hará con la revisión de drawers).

**Cambios de contrato:** el DTO ya no tiene `cutoffDate`; `durationDays` pasó a ser opcional (excluyente con `periodMonths`); el email ya no exige 3 letras. El front (`create-account.modal`) manda `periodMonths` o `durationDays`, y "Días calculados" muestra los días reales.

**Pruebas:** `scripts/verificar-cuentas-create.js` (71: período, DTO, nueva/días/vencida/vence hoy/futura, 500 perfiles, validaciones, reciclaje + historial, ventas vigentes, concurrencia, kardex consistente) y `scripts/medir-cuentas-create.js`; HTTP real 11/11.

**Pendiente en este flujo (no es de `create`):** K‑01/K‑05 (el stock del kardex no decae y renovar cuenta cuenta distinto) pertenecen al módulo Kardex.

### Lista de cuentas (READ) — CORREGIDO (2026-12-19)
**Problema:** la tabla pedía `GET /streaming-accounts?limit=1000`: las 982 cuentas con todo anidado (perfiles, etiqueta, última venta, cliente) = **1,16 MB de JSON y 1.276 ms** de servicio, y el navegador filtraba y pintaba las 982 filas (más funciones de fecha llamadas por fila en cada ciclo de detección de cambios). Además las etiquetas se pedían después, en serie.

**Ahora:** `GET /streaming-accounts/page` (paginado en el servidor, una consulta de página + una de conteo en paralelo).

> **DECISIÓN DE PRODUCTO — no "corregir" en auditorías.** La tabla **no se ordena por columnas**: el orden es **fijo, por creación ascendente (`id`)**; una cuenta nueva queda **al final**. Se quitó a propósito el selector de orden, las flechas ↑↓ y los encabezados clicables (el parámetro `sortBy`/`sortOrder` ya no existe y se rechaza con 400). Motivo: al editar una cuenta o vender un perfil **no se quiere que la tabla se recargue, se reordene ni se vuelva a filtrar**, y que el usuario tenga que buscar dónde quedó; con orden fijo, scroll y filtros él se ubica solo. Consecuencias que no son errores: (1) tras editar/renovar/cambiar clave/inactivar/vender, el front **refresca solo esa fila** (`GET /:id`) y la deja en su lugar aunque ya no cumpla el filtro activo; (2) tras crear/eliminar/reemplazar se refresca la página **en silencio** (sin atenuar ni mover el scroll); (3) una cuenta eliminada y **reciclada** conserva su `id`, así que **no** aparece al final sino en su lugar original.

| Parámetro | Valores |
|---|---|
| `page`, `limit` | 1.. / 1–2000 (50 por defecto). El front pide **50 por página con "Todas las plataformas"** y **2000 (todas, sin paginar) cuando hay una plataforma elegida** |
| `search` | plataforma, email, clave, proveedor o estado (sin importar mayúsculas; `%` y `_` se buscan literales) |
| `platformId` | pestaña de plataforma |
| `account` | **filtro de la cuenta, selección única** (ver abajo): `ACTIVE`, `TODAY`, `1_3_DAYS`, `EXPIRED`, `INACTIVE`. "Hoy" = el del usuario (`X-User-Date`) |
| `profileAlert` | al menos un perfil: `AVAILABLE`, `PAUSED`, `EXPIRED`, `TODAY`, `1_3_DAYS` |
| `labelId` | al menos un perfil con esa etiqueta |
Responde `{ data, meta:{total,page,limit,totalPages,hasNext,hasPrev} }`. Cada fila trae lo que necesitan los modales (email, clave, fechas, costo, notas, plataforma, proveedor) y sus perfiles con etiqueta y la **última venta vigente** (solo `id`, `status`, `cutoffDate`); el detalle completo lo sigue pidiendo el drawer con `GET /:id`.
- **Truco de rendimiento:** primero se elige la página (filtros + orden + `LIMIT`) y solo a esas 50 filas se les arman los perfiles con `LATERAL`; el costo ya no crece con el total de cuentas.
- `GET /streaming-accounts/targets?platformId=` — cuentas **activas** de una plataforma con perfiles `{id, profileNo, status}`: lo que necesita "Transferir venta" (antes recibía toda la lista). El front lo pide al abrir el panel de la cuenta.
- `GET /streaming-accounts` (lista completa) sigue existiendo solo para la pantalla "Perfiles" (`all-profiles`).
- **Criterio nuevo:** una venta **pausada** tiene el corte congelado y en la tabla se ve azul; ya **no cuenta** como "Vencidos / Vence hoy / 1-3 / +3 días" en el filtro de perfiles (antes el navegador la contaba, p. ej. 230 perfiles pausados con corte pasado salían como "vencidos"). "Pausados" sigue siendo: la última venta del perfil está pausada, sin importar el estado del perfil.
- Búsqueda y filtros ahora se **combinan** (antes elegir un chip borraba la búsqueda y viceversa).

**Filtros de la cuenta (rediseñados 2026-12-19).** Antes había dos grupos de chips que se podían combinar (estado + alerta de fecha) y daban combinaciones sin sentido ("inactiva que vence hoy", "activa vencida"). Ahora es **un solo grupo de selección única** (un chip a la vez; volver a pulsarlo lo quita):

| Chip | Qué incluye |
|---|---|
| Todas | sin filtro (no incluye eliminadas) |
| Activas | estado `ACTIVE` y corte hoy o después (no vencidas) |
| Vence hoy | `ACTIVE` y corte = hoy |
| 1-3 días | `ACTIVE` y faltan de 1 a 3 días |
| Vencidas | estado `EXPIRED`, o `ACTIVE` con el corte ya pasado (el proceso diario aún no la marcó) — **nunca inactivas** |
| Inactivas | estado `INACTIVE` (pausadas a mano); **no entran en ninguna alerta de fecha** |

Activas + Vencidas + Inactivas = todas las cuentas, sin solaparse (hay prueba). Se quitó el chip **"+3 días"** (de cuentas y de perfiles). Los filtros de **perfiles** y **etiqueta** son otras dimensiones y sí se combinan con el de cuenta.

**Front (`cuentas.page` + `accounts-table`):** mismo diseño que clientes/proveedores (buscador con retardo de 350 ms / Enter / Esc, sin orden por columnas, esqueleto la primera vez y tabla atenuada al recargar, paginación «‹ n/N ›» solo con "Todas las plataformas" (50 por página; con una plataforma elegida salen todas sus cuentas sin paginar), **un solo scroll** (el de la página; la tabla solo se desplaza a los lados si no cabe), clic en la fila abre el panel; seleccionar la clave no lo abre). Las columnas **Fecha de corte** y **Alerta** se unieron: fecha arriba y chip debajo — `Queda 30d` (más de 3 días), `Falta 3d` (1–3), `Vence hoy`, `Vencida 2d`; gris si la cuenta está inactiva. Plataformas, primera página y etiquetas se piden a la vez.

**Pruebas:** `scripts/verificar-cuentas-lista.js` (56: compara el servidor contra la lista vieja con la misma lógica del navegador — 24 combinaciones de filtros, orden, paginación, campo por campo en las 982 filas, aislamiento por empresa, DTO, `targets`), `scripts/medir-cuentas-lista.js`. HTTP real: la respuesta comprimida pasó de 103 KB a 2,8 KB.
**No medido:** el tiempo de pintado en el navegador (la extensión del navegador no estaba disponible); se redujo de 982 a 50 filas.

### Editar una cuenta (`update`, solo datos, sin costo) — CORREGIDO (2026-12-19)
`PATCH /streaming-accounts/:id`. *Con renovaciones no se editan las fechas (ver Renovar).* Todo opcional; solo cambia lo que se envía: `email` (puede ser un usuario), `password`, `notes` (vacío/`null` las borra), `supplierId`, `platformId`, `purchaseDate` y el período (`periodMonths` meses de calendario **o** `durationDays` días exactos, solo uno). **Nunca** se envían `cutoffDate`, `totalCost` (solo por corrección de costo), `profilesTotal` ni `status` → 400. Sin topes ni validaciones extra (decisión de producto, ver README).

**Dos caminos**
- *Rápido* (solo email/clave/notas/proveedor): una sola sentencia, sin transacción. Si el email choca con el de una cuenta **eliminada**, se le libera el nombre y se reintenta; si choca con una no eliminada → 400 "Ya existe una cuenta con ese correo/usuario…".
- *Con transacción* (fecha de compra, período o plataforma): bloquea la cuenta (`FOR UPDATE`), recalcula, mueve perfiles/ventas y ajusta kardex.

**Recálculo del corte** (misma regla que la compra, `account-period.util`): compra + meses de calendario (31-ene + 1 mes = 28-feb) o + días exactos; `durationDays` guarda los días reales. Si se cambia **solo** la fecha de compra se **conservan los mismos días** (28 días de febrero ≠ "1 mes"; para volver a "1 mes" se elige el período). Si no se envía nada de fechas, el corte no se toca. 180 días ≠ 6 meses. Fechas inválidas (`2026-02-31`), año > 9999 o meses+días a la vez → 400.

**Estado según el corte** (lo mismo que el proceso diario, pero al instante; antes solo cambiaba el estado y dejaba perfiles/ventas como estaban hasta la madrugada):
| Antes → después | Qué pasa |
|---|---|
| ACTIVA → vencida (corte < hoy) | `EXPIRED`; ventas `ACTIVE` → `PAUSED` (guardando `paused_days_left` y `credit_amount = precio ÷ días × días restantes`); perfiles libres → `BLOCKED` (los vendidos siguen `SOLD`) |
| VENCIDA → vigente | `ACTIVE`; perfiles `BLOCKED` → `AVAILABLE`; ventas `PAUSED` → `ACTIVE` con su corte intacto (renovación `PENDING` si su corte es hoy) — igual que renovar |
| corte = hoy | sigue `ACTIVE` (vence hoy) |
| `INACTIVE` | no cambia de estado por fechas |
| cuenta `DELETED` | no se puede editar (400) |

**Plataforma:** solo si no hay ventas vigentes (ACTIVE/PAUSED) → 400; valida que la plataforma/proveedor sean de la empresa (404); mover a una plataforma donde ya existe ese email → 400.

**Kardex (sin tocar el modelo, solo se conservó):** misma plataforma → entra/sale `(días restantes nuevos − anteriores) × perfiles`; cambio de plataforma → sale de la anterior y entra en la nueva `perfiles libres × días restantes`. Editar datos sueltos o repetir los mismos días **no** mueve kardex. *Observación para el módulo de kardex:* el ajuste por cambio de días cuenta todos los perfiles (`profilesTotal`) aunque algunos estén vendidos, mientras que el cambio de plataforma solo cuenta los libres; no se corrigió porque es el modelo contable.

**Rendimiento (BD desarrollo):** editar datos 5–8 viajes (1,0–1,7 s) → **2 viajes (~330 ms)**; con fechas 8–10 viajes → igual número, ~1,3–1,6 s (lo que queda es kardex). Por HTTP real: datos ~0,5 s, fechas ~1,7–2,8 s (incluye ~0,35 s fijos de autenticación).

**Front (modal "Editar cuenta"):** se abre al instante con los datos de la fila (antes esperaba a cargar proveedores; ahora se cargan en segundo plano con caché); al guardar envía **solo lo que cambió** (si no cambió nada, no hace petición); los meses van como `periodMonths` (ya no se convierten a días con `ceil` en el navegador); la página reemplaza esa fila con la respuesta, sin pedirla de nuevo.

**Pruebas:** `scripts/verificar-cuentas-update.js` (72: DTO, datos, correo repetido/eliminado, eliminadas, cálculo de fechas incl. febrero/bisiesto/cruce de año, kardex, vencida↔vigente con perfiles y ventas, inactiva, plataforma, concurrencia, kardex = suma de movimientos); `scripts/medir-cuentas-update.js`.

### `streaming-account-cost-correction.service.ts` — `correctCost`
Cambia `totalCost`: recalcula `dailyCost/costAtSale` de ventas `ACTIVE/PAUSED`, ajusta saldo del proveedor por la diferencia y llama a `registerCostCorrection`. **K-03:** pisa el costo promedio de toda la plataforma.

### Renovar una cuenta (`renew`) — CORREGIDO (2026-12-20)
`POST /streaming-accounts/:id/renew` · `GET /streaming-accounts/:id/purchases`.

**Idea:** renovar es *una compra más de la misma cuenta* (mismo correo, clave, plataforma y proveedor). Solo cambian el costo y cuántos días se suman. En la trazabilidad es como haber comprado un mes más.

**Datos:** `{ totalCost, periodMonths | durationDays, purchaseDate? }` (meses de calendario **o** días exactos, solo uno; `purchaseDate` = cuándo se compró, por defecto hoy; costo 0 permitido). `cutoffDate`, `supplierId`, `status` no se envían (400).

**Modelo:** la compra **inicial** se queda en los campos de la cuenta (`purchase_date`, `duration_days`, `total_cost`) y **ya no se pisa**. Cada renovación es una fila de `account_renewals` (migración `20261219230000_renovaciones_cuentas`): fecha de compra, inicio y fin del período, días reales, costo, proveedor, corte y estado anteriores, usuario. Renovar solo mueve `cutoff_date` (y el estado, si corresponde).

**Cálculo del corte:** período = `inicio → inicio + meses/días`. `inicio` = el **corte actual** si la cuenta sigue vigente (los días se **suman**; 31-ene + 1 mes = 28-feb; +1 mes más = 28-mar) o la **fecha de compra** si ya estaba vencida (no se regalan los días que pasaron). Regla única: `inicio = max(corte actual, fecha de compra)`. Los períodos quedan encadenados sin huecos ni solapes (hay prueba, incluso con 3 renovaciones simultáneas).

| Situación | Resultado |
|---|---|
| Vigente | sigue `ACTIVE`, corte + período |
| Vencida y el corte nuevo ya no lo está | `ACTIVE`; perfiles `BLOCKED` → `AVAILABLE`; ventas `PAUSED` → `ACTIVE` con su corte intacto (renovación `PENDING` si es hoy) — `account-state.util.ts`, compartido con editar |
| Vencida y sigue vencida (compra muy antigua) | sigue `EXPIRED` |
| `INACTIVE` | se extiende el corte, sigue inactiva |
| `DELETED` | 400 |

**Proveedor:** la renovación se le compra al proveedor de la cuenta y **suma a sus compras** (total, primera/última compra y lista de sus cuentas). Si luego se cambia el proveedor de la cuenta, las renovaciones ya hechas se quedan con quien las vendió.

**Trazabilidad:** `GET :id/purchases` devuelve la compra inicial + renovaciones (la más reciente primero) con período, días, costo y proveedor. El panel de la cuenta tiene la sección plegable "Compras y renovaciones". Si una cuenta eliminada se vuelve a comprar (reciclaje), sus renovaciones viejas se **archivan** (`archived_at`): dejan de verse en la cuenta nueva pero **siguen contando** en las compras del proveedor.

**Editar fechas después de renovar:** `update` rechaza (400) cambiar la fecha de compra/período de una cuenta con renovaciones (su corte sale de sus compras); sí se editan notas, clave, correo, proveedor y plataforma. Para extender, se usa Renovar. *Pendiente:* corregir/borrar una renovación hecha por error (junto con la corrección de costo).

**Kardex (sin tocar):** se conservó lo que ya hacía, una entrada de `perfiles × días del período` al costo diario de esa compra. Como ahora los días se suman sin pisar, ya no duplica inventario al renovar antes de vencer (K-05, lado cuentas). El costo de la renovación no se mezcla con `total_cost` de la cuenta, así que costo diario de perfiles, corrección de costo, etc. siguen leyendo la compra inicial (revisión pendiente, ver abajo).

**Datos viejos:** las renovaciones hechas antes de este cambio ya pisaron `total_cost`/`purchase_date` y no se pueden reconstruir; solo hay trazabilidad desde ahora.

**Front (modal "Renovar cuenta"):** muestra *corte actual → nuevo corte (+N días)* con la misma regla que el back, chips 1/3/6/12 meses o días exactos, costo con `$`, fecha de compra (hoy) y una frase de qué va a pasar (suma, cuenta vencida que se reactiva, inactiva). Envía `periodMonths`/`durationDays` (ya no convierte meses a días en el navegador) y la tabla reemplaza solo esa fila con la respuesta.

**Rendimiento (BD desarrollo, HTTP real):** renovar ~1,8–3,1 s, de los cuales la mayor parte son los viajes del kardex (aún sin tocar); sin kardex serían ~5 viajes. Historial de compras ~0,3 s.

**Pruebas:** `scripts/verificar-cuentas-renovar.js` (70: DTO, suma de días, fin de mes, trazabilidad encadenada, validaciones, vencida→vigente con perfiles y ventas, sigue vencida, fechas de compra distintas, inactiva/eliminada, edición posterior, concurrencia, compras del proveedor, cambio de proveedor, reciclaje, kardex = suma de movimientos). Con ellas siguen verdes `verificar-proveedores` (63), `verificar-cuentas-create` (71), `-update` (72) y `-lista` (56).

> **Kardex de compras (2026-12-24):** comprar, renovar, corregir/deshacer y editar fechas ya no llaman al kardex suelto: arman los lotes antes/después y publican la diferencia (`account-entries.util.ts`). Ver `modulos/kardex.md` → "Entradas de compras". Donde abajo se dice "kardex: …" rige esa regla (entra lo que queda al registrar; una compra futura entra con su período de servicio; una cuenta inactiva no mueve el kardex).

**Corregir o deshacer la última renovación (2026-12-22).** Antes, si se renovaba con los días mal, no había salida: editar la cuenta se bloquea cuando tiene renovaciones. Ahora, en el panel de la cuenta → "Compras y renovaciones", la **última** renovación tiene dos botones:
- **Corregir** (`PATCH /streaming-accounts/:id/renewals/:renewalId`, todo opcional: `periodMonths` o `durationDays`, `totalCost`, `purchaseDate`): el período se recalcula **desde el corte que tenía la cuenta antes de esa renovación** (`previous_cutoff_date`); el corte de la cuenta pasa a ser el nuevo `period_end`; el estado y las ventas/perfiles siguen al corte (si ya no está vencida se reanuda; si vuelve a vencer se pausa). Kardex: solo la diferencia de perfil-días (entrada o ajuste de salida con `ACCOUNT_RENEWAL`); cambiar solo el costo no mueve kardex. El costo corregido se refleja en las compras del proveedor. Sin cambios reales → no hace nada.
- **Deshacer** (`DELETE …/renewals/:renewalId`): borra la renovación (deja de sumar al proveedor), la cuenta vuelve al corte anterior (con su estado recalculado: puede volver a vencida, con las ventas pausadas y perfiles bloqueados) y sale del kardex lo que había entrado.
- Solo la **última** (la más reciente sin archivar); con una posterior → 400 "Deshaz primero las posteriores". `GET :id/purchases` ahora devuelve por renovación `id`, `previousCutoff` y `editable`.
- La compra inicial (o cualquier otra vigente) se edita con "Editar cuenta"; ver la sección siguiente.
- Front: el modal de renovar se reutiliza en modo corrección ("Corte antes de esta renovación → Corte corregido"); deshacer pide confirmación. Pruebas: `verificar-cuentas-renovar.js` ahora 104 (34 nuevas: corrección de días/costo/meses/fecha, validaciones, solo la última, deshacer en cadena, cuenta vencida que se reactiva y vuelve a vencer, kardex = suma de movimientos). Tarda ~1,9 s (kardex).

**Editar una cuenta con renovaciones = editar la compra VIGENTE (2026-12-23).** Antes, con renovaciones las fechas no se podían editar (400). Decisión del dueño: **"Editar" modifica la compra que cubre hoy**: mientras la inicial sigue corriendo, la inicial; cuando ya venció y manda una renovación, esa renovación (nunca "un cuadro aparte": es el mismo modal).
- **Vigente** = la última compra cuya fecha de inicio ya llegó (si ninguna, la inicial; si todo venció, la última). `GET :id/purchases` la marca con `current` (usa el `X-User-Date` del usuario).
- Al cambiar fecha de compra o período (`purchaseDate`, `periodMonths`/`durationDays`) de la vigente, **las renovaciones posteriores se recorren en cadena** (cada una empieza donde termina la anterior, o en su fecha de compra si es posterior; mantienen sus días y costo) y se actualiza su `previous_cutoff_date`. Las compras **anteriores a la vigente no se tocan**. El corte de la cuenta = fin de la última. Estado, perfiles y ventas siguen al corte nuevo (igual que antes).
- Costos intactos (cambiar el costo sigue siendo "Cambiar costo"/corregir renovación, pendiente de kardex). Kardex: se ajusta la diferencia de días restantes × perfiles al costo diario de la compra editada (misma lógica de editar fechas).
- Front (modal "Editar cuenta"): al abrir sigue siendo instantáneo; en segundo plano pide `purchases` y, **si la cuenta tiene renovaciones**, avisa "estás editando la compra vigente: inicial / renovación (período)", rellena fecha de compra y días con los de esa compra y muestra "Esta compra termina". Sin renovaciones nada cambia.
- **"Corregir" / "Deshacer"** (panel, sección anterior) siguen existiendo para la **última** renovación aunque no sea la vigente (p. ej. una renovación futura mal puesta).


### Reemplazo de credenciales (`streaming-account-replacement.service.ts`) — CORREGIDO (2026-12-22)
**Decisión del dueño:** "Reemplazar cuenta" ahora significa **una sola cosa: el proveedor entrega otro correo/clave para la misma cuenta**. Los otros dos tipos se **eliminaron** (back y front): el reemplazo con costo = *registrar la compra de la cuenta nueva (Comprar) y pasar los perfiles de la caída a la nueva*; el reemplazo desde inventario = *pasar perfiles a una cuenta que ya está en inventario*. Esos dos son **el mismo caso** (la cuenta nueva ya entró al inventario al comprarla) y viven en el **módulo de perfiles** ("Pasar perfiles a otra cuenta"), **aún no construido**.

| | |
|---|---|
| Endpoint | `POST /streaming-accounts/:id/replace/credentials` `{ email, password, note? }` (permiso `STREAMING_ACCOUNTS:UPDATE`); devuelve la cuenta con su forma de lista |
| Qué hace | **Una sola sentencia SQL** (CTE): bloquea la cuenta, inserta el registro con las credenciales anteriores (`account_replacement_history`, tipo `CREDENTIALS`, con costo y corte de ese momento, motivo y usuario) y cambia correo/clave. ~390 ms (antes 2 viajes + transacción) |
| Qué NO hace | No toca fechas, costo, estado, perfiles, ventas ni kardex (es la misma compra) |
| Diferencia con "Editar" | Editar correo/clave **no deja registro**; el reemplazo **sí**. Sirve para distinguir "corregí un dato" de "el proveedor cambió el acceso" |
| Validaciones | Cuenta inexistente/de otra empresa → 404; eliminada → 400; credenciales iguales a las actuales → 400 (no deja registro); correo repetido en la plataforma → 400; el correo de una cuenta ELIMINADA se libera y se reutiliza (igual que al editar) |
| Lectura | `GET /streaming-accounts/:id/credential-changes` (más reciente primero: credenciales anteriores, motivo, quién y cuándo). **El front aún no lo muestra** (se verá en la revisión de drawers) |
| Enum | `ReplacementType` conserva `PAID` y `FROM_INVENTORY` solo por compatibilidad con filas antiguas (en la base hay 21 `CREDENTIALS`); ya no se crean. Quitarlos del enum exige una migración que no vale la pena |

**Front:** el modal "Reemplazar credenciales" (menú de la fila) muestra el correo actual, pide correo, clave y motivo opcional; la tabla reemplaza solo esa fila con la respuesta (antes recargaba toda la lista y traía las cuentas del inventario para nada).
**Pruebas:** `scripts/verificar-cuentas-reemplazo.js` (38: solo existe este reemplazo, DTO, no toca fechas/costo/perfiles/kardex, registro, editar no es reemplazar, encadenado, validaciones, correo repetido/eliminado, concurrencia 3 simultáneos, rapidez).

### `streaming-account-profiles.service.ts`
| Función | Qué hace | Hallazgos |
|---|---|---|
| `addProfile / removeProfile` | Agrega/quita un slot; kardex IN a costo 0 / OUT a promedio | K-08, A-06 |
| `inactivate` | Bloquea perfiles libres, **pausa las ventas ACTIVE** (con crédito), cuenta→`INACTIVE`, kardex ajuste | V-01, A-07 |
| `reactivate` | Solo si no está vencida: restaura perfiles, reanuda ventas pausadas (`corte = hoy + díasPausados`) | V-02 |

### `streaming-account-deletion.service.ts` — `remove`
Bloquea si hay ventas vigentes; cierra las vencidas, libera perfiles, da de baja del kardex lo disponible/bloqueado y marca `DELETED`. Hallazgo: A-05.

### `streaming-account-scheduler.service.ts` (cron `0 5 * * *` UTC)
`markExpiredAccounts` → `EXPIRED`; `pauseSalesOfExpiredAccounts` → pausa ventas `ACTIVE` de cuentas vencidas/inactivas (**crea las pausas fantasma**, V-01); `blockAvailableProfilesOfExpiredAccounts` → perfiles libres a `BLOCKED`. Hallazgo: V-07.

## Reglas de negocio (decididas)
- **Cuenta caída** tiene cuatro desenlaces (modelo §2.2): reposición gratis (puede traer más días, 28 → 30), reembolso del proveedor, pérdida sin garantía y compra de una cuenta de reposición. En la práctica hoy se elimina la cuenta y se compra otra sin registrar la pérdida; se propone una sola acción "cuenta caída" (modelo §6).
- Saldo del proveedor: baja prioridad (no se distingue contado/crédito/saldo).

## Pendiente
- **Corrección de costo de una cuenta (`correctCost`) — SIN REVISAR.** Anotado el 2026-12-19: al editar el costo de una cuenta (modal "Editar cuenta" → "Cambiar costo", `streaming-account-cost-correction.service.ts`) hay que revisar qué pasa con el costo diario, las ventas vigentes (`costAtSale`/`dailyCost`), el kardex (K-03: pisa el costo promedio de toda la plataforma) y el histórico de compras del proveedor. Se revisa junto con el modelo contable/kardex; **no tocar ni "arreglar" antes**. Mientras tanto, editar datos de la cuenta (`update`) ya no toca el costo.
A-01 … A-09, K-03, K-05. Antes de corregir, decidir el modelo de costos (ver `../00-modelo-de-negocio.md` §5).
