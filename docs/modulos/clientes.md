# Módulo: clientes (`src/customers`) y saldos

## Modelo
`Customer`: `name` (único por empresa), `contact` (teléfono, **texto libre**), `source`, `notes`, `balance` (saldo a favor), `lastPurchaseAt` (desnormalizado), `googleContactId`. Relación con ventas (`Restrict`: no se puede borrar con ventas) y contactos de campañas.

## Funciones (`customers.service.ts`)
| Función | Qué hace | Hallazgos |
|---|---|---|
| `findAll` | Lista paginada con búsqueda (nombre/contacto), filtro por estado y fuente; calcula `customerStatus` | C-01 |
| `findOne` | Ficha con ventas "activas" (`ACTIVE+PAUSED+EXPIRED`) | C-01 |
| `create / update / remove` | CRUD; sincroniza con Google Contacts (fuera de la transacción, errores ignorados) | C-05 |
| `getHistory` | Ventas del cliente y métricas (`totalSpent`, `activeSales`, estado) | C-04 |
| `getSources / getNextCustomerNumber` | Fuentes y siguiente "Cliente N" | C-06 |
| `createFromBot` | Crea cliente "Cliente N" desde el bot (`BOT_COMPANY_ID`); ignora teléfonos que parezcan de proveedores | C-06, C-07 |
Otros: `customers-import-export.service.ts` (importar/exportar Excel; revisión parcial).

## Definición de estado (corregir a esta; modelo §2.5b)
| Estado | Regla |
|---|---|
| Prospecto | sin ventas |
| **Activo** | al menos una venta con días a favor: `ACTIVE` o `PAUSED` (pausada por cuenta caída) |
| ↳ **En reposición** | sub-estado de activo: todas sus ventas con días a favor están `PAUSED` (espera que se le reactive el servicio). Nunca se muestra como inactivo |
| Vencido | solo ventas `EXPIRED` (puede renovar; en 15 días su recompra cuenta como renovación) |
| Inactivo | todas `CLOSED` |
Hoy la intranet cuenta como activas también las `EXPIRED`; hay que separarlas. Datos hoy: 6.537 prospectos, 585 con venta `ACTIVE`, 543 solo con ventas pausadas o vencidas (hay que partirlos entre "en reposición" y "vencido"), 649 inactivos.

## Saldo del cliente (regla del dueño)
Nace de reembolso por los días faltantes de una venta pausada y de pagos de más. **Debe poder usarse** en una compra. Falta: libro de movimientos (`CustomerBalanceMovement`: venta/origen, monto, signo, saldo después), uso en `create`/`renew`, y no borrar créditos al vaciar (V-09).

## Estado tras la corrección (rama `auditoria-correcciones`)
- Estados nuevos: `PROSPECT / ACTIVE (+inReplacement) / EXPIRED / INACTIVE`; filtros `IN_REPLACEMENT` y `EXPIRED` en listado y exportación (misma lógica en `customer-status.util.ts`).
- Teléfonos: `phone.util.ts` (`normalizeContact`, `phoneKey`) se aplica al crear, editar, importar CSV y bot. La búsqueda por teléfono encuentra cualquier formato.
- `createFromBot`: ya no usa la empresa 1 por omisión (falla si falta `BOT_COMPANY_ID`) y busca duplicados por los últimos 9 dígitos.
- `lastPurchaseAt`: ya no se sobrescribe con ventas retroactivas (4 puntos de escritura); el perfil 360 lo calcula desde las ventas.
- Importar CSV: una celda vacía ya no borra datos existentes; exportar CSV neutraliza fórmulas (`=`, `+`, `-`, `@`).
- Llave del bot comparada en tiempo constante.
- `getHistory` (C-04): las métricas se calculan con todas las ventas y el filtro solo recorta la lista; dinero desglosado (comprado, reembolsado, pendiente, neto, saldo, transferido estimado, tasa de devolución) en `customer-finance.util.ts`.
- Campo nuevo opcional `whatsappName` (columna `whatsapp_name`): se guarda desde el bot (ya no va en `notes`), se puede editar a mano (vacío lo borra) y se busca por él.
- Cola del bot (`createFromBot`): cola en memoria por empresa + candado `pg_advisory_xact_lock` en la base de datos dentro de una transacción; el número "Cliente N" se calcula con SQL. Probado con 30 llamadas simultáneas desde 2 procesos.
- **Origen automático:** se eliminó el select y el enum `CustomerSource`. El campo `origin` (`MANUAL` / `BOT`) lo asigna el sistema (crear en la intranet o importar = MANUAL; `from-bot` = BOT). El origen que se elegía a mano pasó a texto histórico (`legacy_source`, `legacy_source_note`, sin perder nada) y solo se ve como pista en la etiqueta. Se quitó `GET /customers/sources`, el filtro `source` (ahora `origin`) y las columnas source/sourceNote del CSV (los CSV viejos con esas columnas se siguen aceptando; se ignoran).
- **Crear a mano:** solo nombre y número. El nombre de WhatsApp se agrega editando.
- **Nombre de WhatsApp siempre al día:** cada vez que el bot reporta un mensaje de un cliente existente, si su nombre de WhatsApp cambió se actualiza (si es igual no escribe; uno vacío no borra el existente). La edición manual del campo puede ser pisada en el siguiente mensaje: es, por definición, el nombre que tiene en WhatsApp.
- Nuevo: `GET /customers/by-phone` y `GET /customers/:id/profile` (ver `../05-contrato-metricas-clientes.md`).

## Pendiente
C-02 (saldo utilizable + libro de movimientos; se hace con ventas, y entonces `estimatedTransferred` pasa a ser exacto). Unificar los 3 teléfonos duplicados y revisar los 22 contactos raros (`revision/clientes-para-revisar.txt`). Nombres "Cliente N": decisión del dueño si se renombran.

## Todo lo que sabemos de un cliente (para decidir qué más se puede hacer)

### A. Campos guardados (tabla `customers`)
| Campo | Qué es | Origen del dato |
|---|---|---|
| `id`, `companyId` | identificador y empresa | sistema |
| `name` | nombre en el sistema ("Cliente N" si lo creó el bot; único por empresa) | bot o manual |
| `whatsappName` | nombre de su perfil de WhatsApp (opcional; se actualiza en cada mensaje) | bot / edición manual |
| `contact` | teléfono normalizado `+593…` (clave = últimos 9 dígitos) | bot o manual |
| `origin` | `MANUAL` o `BOT`, lo detecta el sistema | sistema |
| `legacySource`, `legacySourceNote` | origen antiguo elegido a mano (Facebook, conocido…); solo histórico | datos viejos |
| `notes` | notas libres del operador | manual |
| `balance` | saldo a favor/en contra (pendiente: se define con ventas, C-02) | manual |
| `lastPurchaseAt` | fecha de su última compra (solo avanza) | ventas |
| `lastContactAt` | **última vez que el cliente nos escribió** (lo marca el bot en cada mensaje) | bot |
| `googleContactId` | contacto de Google sincronizado | Google |
| `createdAt`, `updatedAt` | alta y última modificación del registro | sistema |

> **"Último contacto" = último mensaje que ESCRIBIÓ EL CLIENTE** (no los que enviamos nosotros). Se actualiza cuando el bot recibe cada mensaje (`POST /customers/from-bot`). Para clientes anteriores se rellenó desde el agente (`scripts/clientes-ultimo-contacto.js`; hoy solo 1 tenía dato) y el resto se llena solo cuando vuelvan a escribir. Si se quiere incluir también lo que enviamos, habría que sumar la fecha del último mensaje saliente del agente.

### B. Estado calculado (no se guarda)
`PROSPECT` (sin compras) · `ACTIVE` (alguna venta activa o pausada) · `ACTIVE + inReplacement` (algún perfil pausado, esperando reposición) · `EXPIRED` (solo vencidas) · `INACTIVE` (solo cerradas). `totalSales` = cantidad de ventas.

### C. Métricas del perfil 360 (`GET /customers/:id/profile`, `computeFinance`)
Total comprado, total reembolsado, crédito pendiente, consumo neto, saldo, transferido (estimado), tasa de devolución (con y sin pendientes), costo total y margen; ventas por plataforma, tiempo como cliente, recompras, traslados de perfil.

### D. Datos relacionados
- **Ventas** (`streaming_sales`): plataforma, perfil y cuenta (con copia congelada del correo/perfil), precio, costo, días asignados, fechas de venta y corte, estado, días pausados, crédito.
- **Kardex**: movimientos y traslados de perfil ligados a sus ventas.
- **Campañas** (`CampaignContact`): a qué campañas fue agregado y su estado de envío.
- **Google Contacts**: sincronización de nombre/teléfono.

### E. Datos del lado WhatsApp (base del agente, no se copian al sistema)
`contactos`: nombre, `nombrePerfilWhatsapp`, teléfono, `usuarioMeta`, `primerMensajeEn`, `ultimoMensajeClienteEn`, `ultimoEntregadoEn`, `fallosConsecutivos`, `datosExtra`.
`mensajes`: origen (cliente/humano/ia/automático), texto, tipo, fecha y estados (enviado/entregado/leído/fallido).
Ya expuesto: `GET /panel/chats/by-phone` del agente (primer mensaje, último del cliente, conteo por origen, primera respuesta en minutos).

### F. Ideas de lo que se puede hacer con esto
- Clientes **dormidos** (compraron pero no escriben hace X días) y **por vencer** para campañas de renovación.
- **Tiempo de primera respuesta** y cuántos mensajes nos manda antes de comprar (conversión).
- Clientes que **escriben pero nunca compraron** (prospectos calientes) ordenando por último contacto.
- **Tasa de devolución alta** → marcar clientes problemáticos o ajustar la atención.
- Valor del cliente (comprado − reembolsado − costo) para priorizar atención.
- Detectar números duplicados / mal escritos (ver `revision/clientes-para-revisar.txt`).
- Etiquetas o segmentos propios (hoy solo hay notas libres).
- Mostrar `lastContactAt` también en el panel del cliente y como filtro ("sin contacto en 30 días").

### G. Lista de clientes (front)
Columnas: Cliente (inicial, estado en punto de color, nombre de WhatsApp debajo) · Contacto · Última compra · **Último contacto** · **Creado en** · Saldo · acciones. Fechas con "hace N días" y la fecha exacta debajo/al pasar el cursor. Se quitaron el filtro y la columna de origen y la etiqueta "En reposición" (el filtro de estado "En reposición" sigue, como pestaña). El origen sigue visible en el panel del cliente y existe como filtro en el API (lo usan exportación y campañas).

## Pendientes acordados
- **Saldo (C-02):** se trabaja junto con ventas.
- **Conexión con el bot:** pendiente de hacer en ambos lados; ver `07-conexion-bot.md`.
- **Origen "WHATSAPP" antiguo (6.874 clientes marcados Manual) y pruebas automáticas:** se dejan como están, sin cambios.
