# Contrato: métricas del cliente y enlace con el espejo de WhatsApp

Para la ventana **Chats**: al hacer clic en un cliente se ve, a un lado, **lo que dice WhatsApp** (cuándo llegó, cuándo escribió) y **lo que dice el sistema** (qué compró, cuándo vence). Son dos servicios; se unen por el **teléfono** (últimos 9 dígitos), nunca por un id compartido.

```
 Front (Chats) ──► Intranet (back)  GET /customers/by-phone?phone=…     → quién es en el sistema
              │                     GET /customers/:id/profile           → compras, vencimientos, calidad
              └─► Agente (kommo)    GET /panel/chats/by-phone?phone=…    → cuándo llegó, cuándo escribió
                                    GET /panel/chats/:id/messages        → la conversación (ya existía)
```
Ambos usan el mismo JWT (secreto compartido). Intranet además exige el header `x-company-id`; el header `x-user-date` (YYYY-MM-DD) fija "hoy" para calcular días.

## Enlace por teléfono
- Formato canónico de guardado: `+593991234567` (`normalizeContact`). Llegan bien `0991234567`, `991234567`, `593991234567`, `+593 99 123 4567`.
- Clave de comparación: **últimos 9 dígitos** (`phoneKey`). Los dos servicios la usan.
- Contactos con texto o varios números se dejan como están (no se adivina). Están en la sección 7 del listado de revisión.
- Si dos clientes comparten teléfono, `by-phone` devuelve el de menor id y lista el resto en `duplicates`.

## 1. Intranet — `GET /customers/by-phone?phone=<cualquier formato>`
Permiso `CUSTOMERS:READ`. Devuelve `null` si no existe.
`{ id, name, contact, phone, duplicates: number[] }`

## 2. Intranet — `GET /customers/:id/profile`
Permiso `CUSTOMERS:READ`. Siempre calculado desde las ventas (no depende de campos guardados). Tipado en el front: `CustomerProfile360` (`services/customers.service.ts`).

| Sección | Campo | Significado |
|---|---|---|
| `customer` | `id, name, contact, phone, phoneKey` | identidad; `phone` ya normalizado |
| | `whatsappName` | nombre del perfil de WhatsApp (**opcional**; el nombre del sistema sigue siendo "Cliente N") |
| | `origin` | **cómo se creó**, lo detecta el sistema: `MANUAL` (intranet) o `BOT` (escribió por WhatsApp). No se elige |
| | `legacySource, legacySourceNote` | origen que se elegía a mano antes (FACEBOOK, INSTAGRAM, CONOCIDO…). Solo histórico, no se edita |
| | `notes` | notas internas |
| | `customerSince` | cuándo se creó en el sistema |
| | `balance` | saldo a favor (número) |
| raíz | `status` | `PROSPECT` nunca compró · `ACTIVE` días a favor · `EXPIRED` solo vencidas · `INACTIVE` todo cerrado |
| | `inReplacement` | activo con perfiles **pausados** esperando reposición (nunca "inactivo") |
| `metrics` | `totalSales, paidSales, giftSales` | ventas; `giftSales` = precio 0 (obsequios) |
| | `totalPurchased` | suma de precios de **todas** sus ventas (obsequios aportan 0) |
| | `totalRefunded` | crédito ya **devuelto como saldo** por problemas con productos (ventas reembolsadas) |
| | `pendingCredit` | crédito que se le debe por ventas pausadas y aún no pasa a saldo |
| | `netConsumed` (= `totalSpent`) | consumo real: comprado − reembolsado |
| | `balance` | saldo a favor hoy |
| | `estimatedTransferred` | **estimado** de lo que ha transferido: comprado + pagos de más que quedaron como saldo (saldo − reembolsado). Será exacto cuando exista el libro de movimientos del saldo |
| | `refundRate`, `refundRateWithPending` | parte de lo comprado que se devolvió (0–1), sin y con el crédito pendiente. `null` si no ha comprado |
| | `totalCost, margin, avgTicket` | costo, margen (consumo neto − costo) y ticket promedio (sin obsequios) |
| | `firstPurchaseAt, lastPurchaseAt, daysSinceLastPurchase` | fechas |
| | `activeSales, pausedSales, expiredSales, closedSales` | conteo por estado |
| | `platforms` | cuántas plataformas distintas ha comprado |
| `renewals` | `count, rate, windowDays, estimated` | **estimado**: recompra de la misma plataforma entre 7 días antes del corte y 15 después. `rate` = renovadas / ventas ya resueltas (`null` si no hay ninguna) |
| `service` | `transfers` | traslados de perfil (kardex `PROFILE_TRANSFER`) |
| | `pausedNow, possibleReplacements` | pausadas hoy; pausadas que ya tienen una venta nueva de la misma plataforma |
| | `incidents, incidentsPer30Days` | traslados + pausadas, y por cada 30 días de servicio (**calidad**: menor es mejor) |
| `nextExpiry` | venta `ACTIVE` que vence primero | `null` si no hay |
| `liveSales[]` | `saleId, platform, profileNo, accountEmail, status, inReplacement, price, saleDate, cutoffDate, daysLeft` | `daysLeft` de una pausada = días que se le deben; de una vencida es negativo |
| `byPlatform[]` | `platform, sales, spent, lastAt, active` | resumen por plataforma |
| `recentSales[]` | últimas 10 ventas | historial corto |

Limitaciones conocidas (documentadas, no ocultas):
- **Renovaciones estimadas:** el sistema no enlaza una venta con su anterior; se deduce por fechas. Se volverá exacto cuando se guarde la venta anterior.
- **Reemplazos del cliente:** solo se ven traslados y pausas. Un reemplazo hecho "vaciar y vender de nuevo" no se detecta con certeza (`possibleReplacements` es una señal).
- **Motivo de cierre** de ventas cerradas: no existe todavía (I-8).

### Ejemplo (el que pidió el dueño)
Cliente que compró 5 servicios de $20 y a uno se le devolvió su valor por falla: `totalPurchased` $100 · `totalRefunded` $20 · `netConsumed` $80 · `balance` $20 · `estimatedTransferred` $100 · `refundRate` 0,20 (el 20 % de lo que transfirió se le devolvió por problemas).
Un cliente que transfiere $10 y compra $5: `totalPurchased` $5 · `balance` $5 · `estimatedTransferred` $10.

También lo devuelve `GET /customers/:id/history` (`metrics`), que ahora **no cambia al filtrar** por estado de venta (antes mezclaba totales filtrados con conteos sin filtrar).

## 3. Agente — `GET /panel/chats/by-phone?phone=<cualquier formato>`
Requiere sesión. Solo lectura. `null` si el teléfono no tiene chat. Tipado en el front: `ChatPhoneSummary` (`services/chats.service.ts`).

| Campo | Significado |
|---|---|
| `chatId` | id para `GET /panel/chats/:id/messages` |
| `nombre, nombrePerfil, telefono` | nombre guardado, nombre que usa en WhatsApp, teléfono |
| `llegoEn` | fecha de su **primer mensaje** (cuándo llegó) |
| `primerMensajeTexto` | qué dijo al llegar (200 caracteres) |
| `ultimoMensajeClienteEn` | cuándo escribió por última vez |
| `ultimoMensajeEn` | último mensaje del chat (de cualquiera) |
| `mensajes` | `{ cliente, humano, automatico, total }` |
| `primeraRespuestaMin` | minutos hasta nuestra primera respuesta; `null` = sin responder |

## 4. Cómo conectar el panel derecho de Chats
Al seleccionar una conversación/cliente, en paralelo:
1. Si se parte del **cliente** (lista de la intranet): `customers.getProfile(id)` + `chats.summaryByPhone(customer.phone)`.
2. Si se parte del **chat**: `customers.findByPhone(chat.telefono)` → si devuelve cliente, `getProfile(id)`; si es `null`, mostrar **"Prospecto: aún no es cliente"** con los datos de WhatsApp.
Mapa sugerido del panel: *Estado* (`status` + `inReplacement`) · *Cuentas activas* (`liveSales`) · *Próximo vencimiento* (`nextExpiry`) · *Total gastado / margen* (`metrics`) · *Última compra* · *Renovaciones* (`renewals`) · *Calidad* (`service.incidentsPer30Days`) · *WhatsApp* (`llegoEn`, `ultimoMensajeClienteEn`, `mensajes`, `primeraRespuestaMin`).

**Puntuación del cliente** (el placeholder del panel): aún no existe una fórmula; propuesta para decidir luego a partir de `totalSpent`, `renewals.rate`, `daysSinceLastPurchase` e `incidentsPer30Days`.
