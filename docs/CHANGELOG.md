## 2026-12-28 — Panel de ventas en pausa

- **`GET /streaming-sales/paused`** (`STREAMING_SALES:READ`): ventas PAUSED con su cuenta (también eliminadas), cliente, perfil, días y crédito debidos. Filtros: estado de cuenta, plataforma, búsqueda (cuenta/cliente/contacto), "cliente ya con otra venta activa" (probable reemplazo sin cerrar la pausa). Orden fijo: cuentas eliminadas primero.
- **`POST /streaming-sales/:id/empty` arreglado** para estas ventas: solo devuelve días al kardex si la cuenta está ACTIVA (antes inflaba el stock con días de cuentas eliminadas/vencidas), y no libera el perfil si otra venta abierta lo usa.
- Script `scripts/verificar-ventas-en-pausa.js` (32 checks, solo desarrollo).

## 2026-12-27 — Pausas vacías (ventas pausadas sin días pendientes)
- **Causa:** cuando una cuenta y la venta de un perfil vencían el mismo día, el proceso diario marcaba la cuenta como vencida y enseguida **pausaba** todas sus ventas activas, aunque ya no les quedaran días. El proceso de ventas que las vence salta las cuentas no activas, así que quedaban pausadas con 0 días para siempre.
- **Arreglo:** `pauseAccountSalesAndBlockProfiles` y el proceso diario (`streaming-account-scheduler`) solo pausan ventas con días por delante; las que ya no tienen (corte hoy o pasado) pasan a **EXPIRED**.
- **Eliminar cuenta:** solo se bloquea si a algún cliente todavía se le deben días (venta activa vigente o pausada con `paused_days_left > 0`); las pausas vacías se cierran al eliminar. Antes una pausa real con corte ya pasado no bloqueaba y la cuenta se eliminaba dejando deuda colgada.
- **Reactivar (volver a registrar una cuenta eliminada):** solo se rechaza por ventas a las que todavía se les deben días; lo que quedó abierto sin deber nada se cierra. Mensaje nuevo con las opciones (pasar a otra cuenta, reanudar o cerrar).
- **Datos:** `scripts/limpiar-pausas-vacias.js` (simulación por defecto, protegido contra producción). En la copia de producción: 317 ventas (77 en cuentas activas, 215 en eliminadas, 25 en vencidas); 85 cuentas eliminadas quedan reactivables; 119 siguen bloqueadas por pausas con días pendientes reales.
- Pruebas: `verificar-pausas-vacias.js` 16/16.

## 2026-12-26 — Migración del kardex al modelo de lotes (ensayada en copia de producción)
- `scripts/migrar-kardex-a-lotes.js` (simulación por defecto, `--apply`, protegido contra producción) y `scripts/verificar-migracion-kardex.js` (solo lectura). Runbook en `docs/MIGRACION-PRODUCCION.md`.
- Ensayo en copia de producción (empresa 2): 224 cuentas / 621 renovaciones recuperadas, 14.169 movimientos archivados, stock 82.578 → 22.988 perfil-días, 163 entradas de apertura. 20/20 comprobaciones de integridad; pruebas de operaciones sin fallos.
- Se quitó la tabla `account_entry_adjustments` de la migración `20261223120000` (nunca llegó a producción).
- Prueba de proveedores: la referencia SQL ahora incluye las renovaciones en primera/última compra.

## 2026-12-25 — Cementerio de cuentas; se quitan "Cuadre compras" y la importación de cuentas
- **Cementerio** (`GET /streaming-accounts/graveyard`, página `/accounts/graveyard`, botón en Cuentas): cuentas eliminadas con filtros por plataforma (pestañas con contador), proveedor, correo y rango de fecha de baja; orden fijo, la última eliminada primero; fila expandible con fecha en que entró al sistema, renovaciones, ventas y veces recomprada. La fecha de baja es `updated_at` (una cuenta eliminada no se edita). Muestra el correo original aunque se haya renombrado a `__deleted_<id>__…`. Solo lectura.
- **Eliminado el módulo de importación de cuentas por CSV** (`src/streaming-import`, página, servicio y tarjeta en Ajustes): ya no se usa. Con él desaparece el pendiente de alinearlo al modelo de lotes.
- **Eliminada la pantalla "Cuadre compras"** y sus endpoints (`purchases-reconciliation`) y scripts: se reemplaza por la migración del kardex. La tabla `account_entry_adjustments` quedó en la migración `20261223120000` sin uso (pendiente de quitar antes de aplicarla en producción).

## 2026-12-24 — Contabilidad de compras: entradas por lotes + pantalla "Cuadre compras"
- **Entradas de compras al kardex por lotes** (`account-entries.util.ts`): comprar, renovar, corregir/deshacer una renovación, editar fechas (compra vigente y cadena) y cambiar de plataforma publican solo la **diferencia** entre los lotes de antes y de después. Regla: entra lo que le queda a la compra al registrarla (lo pasado se pierde), costo diario fijo. Una cuenta INACTIVA no mueve el kardex. Reemplaza los movimientos sueltos de cada servicio (K-05, parte de K-06/K-08 en el lado de compras). Salidas, ventas, bajas, perfiles y corrección de costo **no se tocaron**.
- **Migración `20261223120000_registro_y_ajustes_de_compras`** (solo desarrollo; sin riesgo: agrega columnas `registered_on` y una tabla): `registered_on` en cuentas y renovaciones (día del usuario) y `account_entry_adjustments`.
- **Cuadre de compras:** `GET /kardex/purchases-reconciliation` y `POST …/:accountId/adjust` + página "Cuadre compras" (chips por causa, plataforma, búsqueda, resumen, botón Ajustar con registro). Las cuentas que ya descuadraban se acoplan a mano, una por una.
- Medición en desarrollo: 409 de 950 cuadran; las demás son por renovaciones del sistema anterior (287), la carga inicial de marzo (210) y otras (47). La diferencia de "±1 día" de la primera medición era zona horaria (se usaba `created_at` en UTC).
- Pruebas: `verificar-compras-kardex.js` 41/41; `ng build` y `tsc` limpios. Pantalla no medida en navegador.
- Pendiente de producción: aplicar la migración (solo agrega) y luego cuadrar a mano.

## 2026-12-23 (tarde) — Kardex: cuadre de compras (solo medición)
- Nuevo `scripts/cuadre-compras-kardex.js` (solo lectura, solo desarrollo): compara, por cuenta, las entradas que deberían salir de sus lotes con las que registró el kardex. Regla de entrada decidida: **solo los días que quedan al registrar** (README, decisiones). Resultados y causas en `modulos/kardex.md` → "Cuadre de compras". No se corrigió ni se tocó nada del histórico.

## 2026-12-23 — Cuentas: "Editar" modifica la compra vigente (también con renovaciones)
- **Antes:** una cuenta con renovaciones no dejaba editar fechas (400). **Ahora:** "Editar" cambia la **compra vigente** (la que cubre hoy: la inicial mientras corre; la renovación cuando ya mandó esa). Las renovaciones posteriores se recorren en cadena (con su `previous_cutoff_date`), las anteriores no se tocan, el corte = fin de la última; estado, perfiles, ventas y kardex (diferencia de días × perfiles) siguen al corte. Sin migraciones.
- `GET :id/purchases` marca `current` (compra vigente). Modal de editar: en segundo plano detecta renovaciones y avisa qué compra edita.
- Pruebas: `verificar-cuentas-renovar.js` (se reemplazaron los 2 rechazos por 19 comprobaciones: vigente inicial / renovación / todo vencido / hueco entre compras, cadena, costos intactos, kardex). `ng build` y `tsc` limpios. Modal en navegador no medido.

## 2026-12-22 (tarde) — Cuentas: corregir o deshacer la última renovación
- **Problema:** una renovación hecha con los días mal no se podía arreglar (editar la cuenta se bloquea cuando tiene renovaciones, a propósito: el corte se calcula de sus compras). Era un hueco, no un error de cálculo.
- **Solución:** en "Compras y renovaciones" del panel, la última renovación tiene **Corregir** (días/meses, costo, fecha de compra; el corte se recalcula desde el que tenía antes de esa renovación) y **Deshacer** (la borra y la cuenta vuelve al corte anterior). Solo la última. Estado, ventas pausadas/reanudadas, perfiles, kardex (solo la diferencia de perfil-días) y compras del proveedor quedan consistentes. Sin migraciones.
- `GET /streaming-accounts/:id/purchases` devuelve ahora `id`, `previousCutoff` y `editable` por renovación. El mensaje del bloqueo al editar explica dónde corregir.
- Pruebas: `verificar-cuentas-renovar.js` 104/104; `ng build` y `tsc` limpios. Modal/panel en navegador no medido.

## 2026-12-22 — Cuentas: reemplazo de credenciales (los otros dos reemplazos se eliminan)
- **De 3 tipos de reemplazo a 1.** Quedó solo **"Reemplazar credenciales"** (el proveedor entrega otro correo/clave para la misma cuenta): cambia correo/clave y **deja registro** (credenciales anteriores, motivo, quién, cuándo), a diferencia de "Editar", que no deja rastro. Una sola sentencia SQL (~390 ms).
- **Eliminados** `replacePaid` (con costo) y `replaceFromInventory` (desde inventario), sus DTO, endpoints, métodos y la lógica del modal: pisaban `total_cost`/`purchase_date` (rompían la trazabilidad), no sumaban al proveedor y movían el kardex a mano. Nadie los usaba (los 21 reemplazos registrados son `CREDENTIALS`). Reemplazo con costo = comprar la cuenta nueva + **pasar perfiles** a ella; desde inventario = lo mismo → ambos son el futuro módulo de perfiles ("Pasar perfiles a otra cuenta"), pendiente.
- Nuevo `GET /streaming-accounts/:id/credential-changes` (el front aún no lo muestra). `freeDeletedEmail` pasó a `account-state.util.ts` para que lo usen editar y reemplazar. Sin migraciones.
- Hallazgo A-02 (tres rutas confusas) resuelto; A-03 (mover ventas con kardex a mano) queda para el módulo de perfiles.
- Front: modal simple (correo actual, correo/clave nuevos, motivo opcional); la tabla actualiza solo esa fila.
- Pruebas: `verificar-cuentas-reemplazo.js` 38/38; `ng build` y `tsc` limpios.

## 2026-12-20 — Cuentas: renovar (`renew`)
- **Renovar = una compra más de la misma cuenta.** Mismo correo, clave y proveedor; solo cambian el costo y los días. Los días se **suman** al corte vigente (o cuentan desde la fecha de compra si ya venció). Antes se pisaban `purchase_date`/`duration_days`/`total_cost` y se perdía la historia.
- **Trazabilidad:** nueva tabla `account_renewals` (migración `20261219230000_renovaciones_cuentas`, solo agrega una tabla; aplicada solo en desarrollo) y `GET /streaming-accounts/:id/purchases`. Panel de la cuenta: sección "Compras y renovaciones".
- **Proveedores:** las renovaciones suman a sus compras (total, primera/última compra, lista de cuentas). Se resuelve la limitación anotada en proveedores.
- Períodos con meses de calendario o días exactos, calculados en el back (igual que la compra); estado, perfiles y ventas siguen al corte (utilidad compartida con editar); editar fechas de una cuenta con renovaciones se rechaza; el reciclaje archiva las renovaciones viejas.
- Hallazgos A-04 y K-05 (lado cuentas) corregidos. Kardex sin tocar (conserva su entrada por período).
- Front: modal rediseñado (corte actual → nuevo, chips de período, costo, nota de qué va a pasar); la tabla actualiza solo esa fila.
- Pruebas: `verificar-cuentas-renovar.js` 70/70; las demás siguen verdes (proveedores 63, create 71, update 72, lista 56); HTTP real; `ng build` y `tsc` limpios. Modal en navegador no medido.
- Pendiente de producción: aplicar la migración (solo crea una tabla; antes, las migraciones irreversibles anteriores).

## 2026-12-19 (noche) — Cuentas: editar datos (`update`)
- Editar datos sueltos: 5–8 viajes (1,0–1,7 s) → 2 viajes (~330 ms), sin transacción. Cambios de fecha: misma cantidad de viajes (kardex).
- **Errores corregidos en el recálculo:** (1) al pasar a vencida/vigente por la fecha solo cambiaba el estado de la cuenta; ahora los perfiles y las ventas siguen (pausa con crédito / reanudación, igual que el proceso diario y renovar); (2) se podían editar cuentas eliminadas; (3) `parseDate` aceptaba fechas imposibles (`2026-02-31`); (4) los meses se convertían a días con `ceil` en el navegador y no coincidían con la regla de la compra → ahora `periodMonths`/`durationDays` calculados en el back; (5) `status` estaba en el DTO pero se ignoraba → eliminado; (6) el email exigía 3+ caracteres (puede ser un usuario) → 1+; (7) el mensaje de plataforma con ventas ahora dice "vigentes (activas o pausadas)"; (8) sin bloqueo, dos ediciones simultáneas podían descuadrar el kardex → `FOR UPDATE`.
- Front: el modal abre al instante, envía solo lo que cambió y la tabla reemplaza solo esa fila con la respuesta (sin otra petición).
- Kardex sin tocar (observación anotada en `modulos/cuentas.md`). Pruebas: `verificar-cuentas-update.js` 72/72; HTTP real; `ng build` y `tsc` limpios. Modal en navegador no medido.

## 2026-12-19 (noche) — Cuentas: lista (READ) paginada
- Nuevo `GET /streaming-accounts/page` (búsqueda, orden —por defecto fecha de corte—, filtros y alertas en el servidor, 50 por página) y `GET /streaming-accounts/targets` (destinos livianos para reemplazar/transferir). Sin migraciones.
- Rendimiento (BD desarrollo, 982 cuentas / 2.099 perfiles): 1.276 → ~185 ms de servicio, 1.158 KB → ~29 KB de JSON (103 KB → 2,8 KB comprimido); el navegador pinta 50 filas en vez de 982. Plataformas, cuentas y etiquetas se piden en paralelo.
- Front: tabla con el diseño de clientes/proveedores; columnas Fecha de corte y Alerta unidas (fecha + chip `Queda 30d` / `Falta 3d` / `Vence hoy` / `Vencida 2d`).
- **Filtros de cuenta rediseñados:** un solo grupo de selección única (Todas · Activas · Vence hoy · 1-3 días · Vencidas · Inactivas) en vez de estado + alerta combinables (daban "inactiva que vence hoy", "activa vencida"). "Vencidas" nunca incluye inactivas y recoge las activas con corte pasado; las inactivas no entran en alertas de fecha. Se quitó "+3 días". Parámetro `account` (reemplaza `status` y `alert`). Prueba de coherencia: Activas+Vencidas+Inactivas = todas, sin solaparse.
- **Sin orden por columnas (decisión de producto):** orden fijo por creación ascendente, la cuenta nueva va al final; `sortBy`/`sortOrder` eliminados (400 si se envían). Tras editar/renovar/vender solo se refresca esa fila y nada se mueve. Anotado en `docs/README.md` ("Decisiones de producto que NO se deben corregir en auditorías") y `modulos/cuentas.md`.
- Un solo scroll (se quitó el de la tabla). "Todas las plataformas": 50 por página; con una plataforma elegida se muestran todas sus cuentas sin paginar (`limit` máx. 2000; la más grande, 419 cuentas, ~180 ms y 234 KB sin comprimir).
- Cambio de criterio: las ventas pausadas ya no cuentan como vencidas/por vencer en el filtro de perfiles. Búsqueda y filtros se combinan.
- Comprobaciones: `verificar-cuentas-lista.js` 53/53; HTTP real; `ng build` y `tsc` limpios. Pintado en navegador no medido.

## 2026-12-19 (noche) — Cuentas: compra (`create`)
- El **corte lo calcula el back**: `periodMonths` (meses de calendario) o `durationDays` (días exactos), excluyentes. `durationDays` guardado = días reales (1 mes de febrero = 28). Se rechaza `cutoffDate` del cliente. Resuelve A-09.
- **Reciclaje con trazabilidad** (A-05): tabla nueva `account_reactivation_history` (migración `20261219220000_historial_reactivacion_cuentas`, solo agrega una tabla) y `GET /streaming-accounts/:id/reactivations`. No se recicla si la cuenta eliminada tiene ventas vigentes.
- Sin topes nuevos a propósito (hasta 500+ perfiles, usuario en vez de correo, textos libres). Mensaje de duplicado corregido (incluye inactivas y vencidas). Compras simultáneas del mismo email → 400, no 500. Transacción con 15 s de tope.
- Rendimiento (BD desarrollo): compra nueva 13→9 viajes (1985→1377 ms); reciclar 14→11 (2193→1649 ms). El resto es del kardex (aún sin tocar).
- Front: el modal manda meses o días y muestra los días reales.
- Comprobaciones: `verificar-cuentas-create.js` 71/71; HTTP real 11/11; `ng build` y `tsc` limpios.

## 2026-12-19 (noche) — Proveedores: se elimina el saldo y nace el histórico de compras
- Back: quitada la columna `suppliers.balance` y todos los movimientos de saldo (crear, renovar, reponer, corregir costo, cambiar de proveedor, importar). Borrado `POST /suppliers/:id/balance`. Nuevo `GET /suppliers` paginado con búsqueda y orden y estadísticas (cuentas activas, totales, primera/última compra, total comprado) y `GET /suppliers/options` para selectores. Validación de DTO (nombre/contacto/notas, sin campos extra).
- Migración `20261219210000_quitar_saldo_proveedores` (**irreversible**). No aplicada en producción todavía; hacer copia (rama de Neon) antes.
- Rendimiento (BD desarrollo): editar 3→1 viajes (306→154 ms), eliminar 2→1 (516→156 ms), detalle 170→154 ms; crear y listar sin pérdida (listar ahora trae página + total + estadísticas).
- Front: tabla de proveedores al estilo de clientes (columnas Última compra y Cuentas activas; sin Saldo), drawer con primera/última compra, modal "Ajustar saldo" eliminado, `ago()` movida a `utils/date.utils.ts` (`agoLabel`) y compartida con clientes; los selectores de cuentas usan `/suppliers/options`.
- Comprobaciones: `verificar-proveedores.js` 63/63; HTTP real 21/21 (la ruta del bot no registrada falla, ya era así).

## 2026-12-19 (noche) — Plataformas: revisión y rendimiento
- Corregido: un nombre de solo espacios creaba una plataforma vacía; la normalización dañaba nombres con tilde/ñ; los conteos incluían cuentas eliminadas; el mensaje al eliminar omitía que el inventario (kardex) también lo impide.
- Rendimiento: editar 2→1 viajes (307→176 ms) y eliminar 2→1 (718→193 ms) en la base de desarrollo; listar/detalle/crear ya eran 1 viaje. Front: lista en memoria 60 s por empresa.
- Comprobaciones: `verificar-plataformas.js` 43/43; los 30 nombres existentes no cambian con la regla nueva.

## 2026-12-19 (noche) — Se elimina el módulo de campañas
- Back: borrado `src/campaigns` (módulo, controladores, DTOs), `sendCampaignBatch` de `BotService`, modelos `Campaign`/`CampaignContact` y sus 3 enums del esquema.
- Migración `20261219200000_eliminar_campanas` (**irreversible**): borra `campaigns` y `campaign_contacts`. En producción había 1 campaña y 0 contactos.
- Front: borradas las páginas de campañas y detalle, los modales, `campaigns.service.ts`, las rutas y el menú (escritorio y móvil).

# Registro de cambios (rama `auditoria-correcciones`)

## 2026-12-19 (noche) — Velocidad, "último contacto" y nueva lista de clientes
**Código (back)**
- Autenticación: `JwtStrategy` 1 consulta (antes 3 × 2 + 1 de empresa), el guard no revalida si ya autenticó, `CompanyScopeGuard` reutiliza el dato. `PrismaService` con `PRISMA_LOG_QUERIES=1`.
- Clientes: `customers.queries.ts` (SQL con lista blanca de orden, `LIKE` escapado); listar/detalle/crear/editar/borrar en 1 viaje; bot en 1 sentencia; perfil e historial en paralelo / `relationLoadStrategy: 'join'` (preview `relationJoins`).
- Migración `20261219180000_customer_last_contact`: `customers.last_contact_at`; el bot lo marca en cada mensaje. Orden por `lastContactAt`. `balance` ahora se valida como monto.
- Resultado: lista 2254→376 ms, historial 2457→458 ms (ver `06-rendimiento.md`).
**Front**: lista con columnas Último contacto y Creado en; sin filtro/columna de origen ni etiqueta "En reposición"; buscador con limpiar/Enter/Esc, pestañas de estado, cabecera fija, esqueleto, estado vacío, paginación completa.
**Datos (solo dev)**: 1 cliente con `last_contact_at` desde el agente. Scripts nuevos: `verificar-auth.js` (26/26), `clientes-ultimo-contacto.js`.
- `from-bot`: `name` pasa a ser opcional (WhatsApp no siempre trae nombre). Documentada la conexión pendiente con el bot en `07-conexion-bot.md`.
**Comprobaciones**: módulo 108/108, cola del bot completa (30 simultáneas), HTTP clientes 30/30, historial 29/29, escritura 12/13 (el fallo conocido es el contacto vacío al importar, intencional).

## 2026-12-19 (tarde) — Origen automático del cliente y nombre de WhatsApp al día
**Código**
- Migración `20261219120000_customer_origin_auto`: enum `CustomerOrigin (MANUAL, BOT)`, columna `origin`, backfill (`BOT` donde `source_note = 'BOT'`: 1.261; el resto `MANUAL`: 7.054 en la empresa 2), y `source`/`source_note` pasan a texto `legacy_source`/`legacy_source_note`; se elimina el enum `CustomerSource`. No se borró ningún dato (respaldo en `revision/respaldos/origen-clientes-*.json`).
- DTOs: crear = nombre + número; editar agrega `whatsappName`; el filtro del listado pasa de `source` a `origin`; se elimina `GET /customers/sources`.
- Bot: marca `origin = BOT` y en cada mensaje de un cliente existente actualiza `whatsappName` si cambió.
- Importar/exportar CSV: plantilla `name,contact,notes,balance` (CSV viejos aceptados); la exportación trae `origin` y `whatsappName`.
- Front: crear solo pide nombre y número; editar sin origen y con nombre de WhatsApp; lista y panel muestran "Manual/Bot" (con el origen anterior de ayuda); filtro por origen; campañas y reportes usan `origin`. Se detectó con `ng build` (no con `tsc`) una plantilla de campañas que usaba el campo viejo.

**Comprobaciones**: cola del bot 14/14 incluyendo "mismo nombre no escribe", "nombre cambiado se actualiza aunque llegue con otro formato de teléfono" y "nombre vacío no borra"; HTTP historial/origen 29/29 (crear rechaza `source` y `whatsappName`, filtros, origen histórico conservado, exportación), clientes 30/30; módulo 108/108.

## 2026-12-19 — Clientes, segunda parte: dinero, cola del bot y nombre de WhatsApp
**Código**
- `customers/customer-finance.util.ts` (nuevo): comprado, reembolsado, crédito pendiente, consumo neto, saldo, transferido (estimado), tasas de devolución y margen. Lo usan `getHistory` y el perfil 360.
- `getHistory` (C-04): las métricas ya no dependen del filtro; ventas reembolsadas no se cuentan como "gastado".
- Migración `20261219000000_customer_whatsapp_name`: columna opcional `customers.whatsapp_name`. DTOs, búsqueda, perfil, listado y bot la usan. El bot guarda el nombre ahí y no en `notes`.
- `createFromBot`: cola en memoria por empresa + transacción con `pg_advisory_xact_lock`; camino rápido sin turno para quien ya existe; reintento si hay choque de nombre. Numeración con SQL (antes cargaba todos los clientes).
- Front: campo "Nombre en WhatsApp" al crear/editar, nombre de WhatsApp en la lista, resumen de dinero en el panel del cliente (transferido, comprado, devuelto con %, crédito pendiente). Se corrigió el filtro "Cancelados" del panel, que siempre daba error 400 porque ese estado no existe (ahora: activos, en reposición, vencidos, cerrados).

**Datos** (solo rama de desarrollo, con respaldo en `revision/respaldos/`)
- 898 clientes con `whatsapp_name` rellenado (897 desde la nota del bot, 1 desde el perfil del agente). Las notas no se tocaron. 7.417 quedan vacíos (no hay dato).

**Comprobaciones**
- `verificar-clientes.js`: 108 correctas (suma pruebas de dinero: ejemplo de $100 con $20 devueltos, pago de más, crédito pendiente, obsequio; y 40 clientes con reembolso o crédito contra SQL).
- `verificar-cola-bot.js`: 30 llamadas simultáneas desde 2 procesos → 30 clientes, números consecutivos sin huecos ni repetidos, repetir teléfonos no duplica, nombre de WhatsApp en su campo, base de datos igual que antes.
- HTTP: historial 18/18 (métricas idénticas con cada filtro), campo `whatsappName` (crear, editar, borrar, buscar, límite 120), y las suites anteriores sin regresiones.

**Lecciones**
- En plantillas de TypeScript (`` $queryRaw`…` ``) `\s` y `\D` se convierten en `s` y `D`: la consulta del máximo devolvía siempre 0. Se usa `[[:space:]]` y `[0-9]`. La prueba de concurrencia lo detectó.
- Los scripts de prueba que escriben datos identifican sus filas con una marca propia (nombre de WhatsApp + origen BOT + sin ventas) y abortan si el rango ya está ocupado; un prefijo de teléfono mal elegido casi toca clientes reales (la llave foránea lo impidió).

## 2026-12-16 — Módulo 1: Clientes
**Código**
- `customers/phone.util.ts` (nuevo): normalización a `+593…` y clave de 9 dígitos.
- `customers/customer-status.util.ts` (nuevo): estados `PROSPECT / ACTIVE / EXPIRED / INACTIVE` + `inReplacement`; filtros compartidos listado/exportación.
- `customers/customers-profile.service.ts` (nuevo) + rutas `GET /customers/by-phone` y `GET /customers/:id/profile`.
- `customers.service.ts`: estados, búsqueda por teléfono, normalización, bot sin empresa por omisión y sin duplicados por formato.
- `customers-import-export.service.ts`: importar sin borrar datos con celdas vacías, normalizar contacto, exportar sin inyección de fórmulas, filtros iguales a los del listado.
- `streaming-sales.service.ts` y `account-importer.service.ts`: `lastPurchaseAt` solo avanza (no retrocede por ventas con fecha antigua).
- `common/guards/bot-api-key.guard.ts`: comparación en tiempo constante.
- Agente (otro proyecto): `GET /panel/chats/by-phone` (resumen de WhatsApp, solo lectura).
- Front: tipos `CustomerProfile360`, `ChatPhoneSummary`, métodos `getProfile`, `findByPhone`, `summaryByPhone`; filtros "En reposición" y "Vencidos"; etiqueta "En reposición" en la lista.

**Datos** (solo en la rama de BD de desarrollo, con respaldo en `revision/respaldos/`)
- 717 teléfonos normalizados (los que traían texto o varios números no se tocaron) y 66 `lastPurchaseAt` recalculados. Sin pérdidas: 14.939 clientes y 7.842 ventas antes y después, 0 ventas o contactos de campaña huérfanos.

**Comprobaciones** (scripts en `scripts/`)
- `verificar-clientes.js`: 62 correctas (teléfonos, estados, perfil 360 contra SQL en 25 clientes, búsqueda por 3 formatos).
- Pruebas HTTP contra el back local: 30 correctas (sin token 401, aislamiento entre empresas 404, inyección SQL, campos no permitidos 400, estados suman el total, bot) y 12 de escritura (crear, editar, importar, borrar con y sin ventas); los clientes de prueba se eliminaron.
- `invariantes.js`: C-03 de 66 a 0; el resto sin cambios (módulos siguientes).
