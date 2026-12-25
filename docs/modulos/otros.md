# Otros módulos

## Reportes (`src/reports`) — lectura completa
| Función | Qué hace | Hallazgos |
|---|---|---|
| `streamingSalesReport` | Ventas paginadas con ingreso, costo y utilidad | R-01 (filtra `ACTIVE` por defecto; usa costo 0) |
| `streamingSalesSummary` | Totales del periodo | R-01 |
| `streamingSalesByDay / ByPlatform` | Agregados SQL | R-01, R-02 (UTC) |

## Campañas — ELIMINADO (2026-12-19)
El módulo (`src/campaigns`, tablas `campaigns` y `campaign_contacts`, páginas y menú del front) se quitó porque no se usa. Migración `20261219200000_eliminar_campanas`.

## Importación de cuentas — ELIMINADO (2026-12-25)
El módulo `src/streaming-import` (CSV de cuentas+ventas), su página y la tarjeta de Ajustes se quitaron: cumplió su función de cargar las cuentas antiguas. Queda `customers-import-export` (clientes).

## Proveedores (`src/suppliers`) — CORREGIDO (2026-12-19)
**Ya no hay saldo.** Se eliminó el modelo de saldo (columna `suppliers.balance`, "ajustar saldo", y los descuentos/sumas al crear, renovar, reponer, corregir costo, cambiar de proveedor e importar cuentas). En su lugar, el **histórico de compras** se calcula siempre desde las cuentas asignadas al proveedor (todas, sin importar su estado):

| Dato | Cómo se calcula |
|---|---|
| Cuentas activas | `COUNT` de cuentas `ACTIVE` |
| Cuentas totales | `COUNT` de todas las cuentas |
| Primera compra / Última compra | `MIN` / `MAX` de `purchase_date` de las cuentas **y de las renovaciones** (`account_renewals`) |
| Total comprado | `SUM(total_cost)` de las cuentas (compra inicial) **+ de las renovaciones** que se le compraron a ese proveedor |

- API: `GET /suppliers` paginado `{data, meta}` con `search` (nombre o contacto), `sortBy` (`name`, `lastPurchaseAt`, `activeAccounts`, `totalPurchased`, `createdAt`), `sortOrder`, `page`, `limit` (máx. 200). Sin compras (`NULL`) siempre al final. `GET /suppliers/options` trae solo `id, name, contact` para los selectores (crear/editar cuenta). Se eliminó `POST /suppliers/:id/balance`.
- Validación: nombre 2–80 (se compactan espacios), contacto 7–40 (sin espacios), notas ≤ 2000; campos desconocidos se rechazan (un `balance` enviado da 400). Nombre repetido en la misma empresa → 400. Eliminar con cuentas asociadas → 400 (la base lo impide). Otra empresa → 404.
- Rendimiento: crear, editar, eliminar y detalle = 1 viaje (antes editar 3 y eliminar 2); listar = 2 consultas en paralelo (página + total) con las estadísticas por `LEFT JOIN LATERAL` solo para las filas devueltas.
- Front: tabla igual a la de clientes (búsqueda con retardo, orden por columna, paginación del servidor, esqueleto, menú ⋮ con Editar/Eliminar). Columnas: Proveedor, Contacto, **Última compra**, **Cuentas activas**. El drawer muestra primera y última compra, cuentas activas y total comprado.
- Google Contacts: se sincroniza en segundo plano al crear/editar/eliminar (no bloquea la respuesta).
- Migración `20261219210000_quitar_saldo_proveedores` (**irreversible**: borra la columna; hoy el saldo total era −$11.876,80, que dejaba de ser fiable).
- **Renovaciones (resuelto 2026-12-20):** renovar una cuenta ya NO sobrescribe `total_cost`/`purchase_date`: cada renovación es una fila en `account_renewals` (con su proveedor, costo y fechas) y suma a las compras del proveedor. La lista de cuentas del proveedor muestra por cuenta lo que se le compró a ESE proveedor (compra inicial si es suya + sus renovaciones), de modo que la suma de la lista = "Total comprado". Si después se cambia el proveedor de la cuenta, la compra inicial pasa al nuevo y las renovaciones ya hechas se quedan con quien se las vendió. Reemplazar una cuenta (2026-12-22) ya no sobrescribe nada: quedó solo el cambio de credenciales; "reponer" será comprar la cuenta nueva + pasar perfiles.
- Pruebas: `scripts/verificar-proveedores.js` (63), `scripts/medir-proveedores.js`; rutas HTTP verificadas (21/21 relevantes).
- Pendiente: la ruta del bot `GET /suppliers/contacts` (`SuppliersBotController`) existe pero **no está registrada** en el módulo (ya era así); el bot ya no la usa. Revisar el drawer (ver "Tareas pendientes").

## Plataformas (`src/streaming-platforms`) — CORREGIDO (2026-12-19)
CRUD de plataformas: una sentencia SQL por operación (listar, detalle, crear, editar, eliminar = 1 viaje).
- Nombre: se normaliza a "Formato Título" con tildes y ñ (antes `\b\w` daba "MúSica"/"PañAles"), sin espacios sobrantes, 2–60 caracteres. Solo espacios ya no se acepta (antes creaba una plataforma con nombre vacío).
- Listar/detalle cuentan solo cuentas **vigentes** (no las `DELETED`); el detalle suma ventas históricas.
- Eliminar: la base lo impide si ya hubo cuentas (aunque estén eliminadas), ventas o inventario (kardex); el mensaje recomienda **desactivar**. Las etiquetas de perfil se borran con la plataforma (cascada).
- Editar/eliminar de otra empresa → 404; EMPLOYEE → 403.
- Front: la lista se guarda 60 s en memoria (por empresa) y se invalida al crear/editar/eliminar.
- Pruebas: `scripts/verificar-plataformas.js` (43), `scripts/medir-plataformas.js`.
- Pendiente (módulo cuentas): crear una cuenta en una plataforma **inactiva** hoy se permite.

## Empresas, etiquetas — revisión parcial
`companies.remove` borra en cascada (S-02). Etiquetas (`profile_labels`): CRUD.

## Seguridad y plataforma — revisión básica
- JWT (7 días), guard de empresa (`CompanyScopeGuard` correcto: valida pertenencia por `x-company-id`), permisos por usuario revalidados en cada petición.
- `BotApiKeyGuard` para rutas del bot. Hallazgos: S-01 … S-08.

## Google (`src/google`) — revisión superficial
Sincroniza contactos de clientes/proveedores con Google Contacts por empresa (token de refresco en `Company`). No se audita aún.

## Bot (`src/bot`) — revisión superficial
Cliente HTTP al bot antiguo (estado, activar/desactivar, envío de campañas). El nuevo agente de WhatsApp (`kommo-agent`) es otro servicio.
