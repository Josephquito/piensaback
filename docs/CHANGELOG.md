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
