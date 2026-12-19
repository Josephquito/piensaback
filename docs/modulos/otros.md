# Otros módulos

## Reportes (`src/reports`) — lectura completa
| Función | Qué hace | Hallazgos |
|---|---|---|
| `streamingSalesReport` | Ventas paginadas con ingreso, costo y utilidad | R-01 (filtra `ACTIVE` por defecto; usa costo 0) |
| `streamingSalesSummary` | Totales del periodo | R-01 |
| `streamingSalesByDay / ByPlatform` | Agregados SQL | R-01, R-02 (UTC) |

## Campañas (`src/campaigns`) — lectura completa
Crea campañas y contactos; envía lotes por el bot viejo (`BotService`); callbacks `markSent/markFailed/markResponded`; el evento `sale.created` marca `PURCHASED`. Hallazgos: R-03, R-05. Solo existe 1 campaña.

## Importación (`src/streaming-import`, `customers-import-export`) — revisión parcial
Importa cuentas+ventas desde Excel/CSV: crea cuentas, descuenta saldo del proveedor, registra kardex IN/OUT y `lastPurchaseAt`. **Pendiente de auditar línea por línea**, es una de las rutas que más puede generar datos inconsistentes.

## Proveedores (`src/suppliers`) — revisión parcial
CRUD con sincronización de Google Contacts; `adjustBalance` (ver S-08); no hay registro de pagos. Saldo total de la empresa: −$11.876,80.

## Empresas, plataformas, etiquetas — revisión parcial
`companies.remove` borra en cascada (S-02). Plataformas y etiquetas (`profile_labels`): CRUD.

## Seguridad y plataforma — revisión básica
- JWT (7 días), guard de empresa (`CompanyScopeGuard` correcto: valida pertenencia por `x-company-id`), permisos por usuario revalidados en cada petición.
- `BotApiKeyGuard` para rutas del bot. Hallazgos: S-01 … S-08.

## Google (`src/google`) — revisión superficial
Sincroniza contactos de clientes/proveedores con Google Contacts por empresa (token de refresco en `Company`). No se audita aún.

## Bot (`src/bot`) — revisión superficial
Cliente HTTP al bot antiguo (estado, activar/desactivar, envío de campañas). El nuevo agente de WhatsApp (`kommo-agent`) es otro servicio.
