# 07 · Conexión intranet ↔ bot (agente de WhatsApp)

**Estado: conectado en código, pendiente de probar en producción.** El bot (`kommo-agent`, `src/integrations/intranet`) ya llama a `from-bot` en cada mensaje del cliente. Falta desplegar y ejecutar las pruebas de abajo.

## Para qué sirve
Cada vez que un cliente escribe por WhatsApp, el bot avisa a la intranet y esta, en una sola consulta:
1. **Crea al cliente** si es nuevo ("Cliente N" consecutivo, `origin = BOT`, con su nombre de WhatsApp).
2. **Marca su "Último contacto"** (`last_contact_at`) si ya existe.
3. **Mantiene al día su nombre de WhatsApp** (solo si cambió; un nombre vacío nunca borra el guardado).
4. **Ignora proveedores** (teléfonos de la tabla de proveedores).

Sin esta conexión: no se crean clientes automáticamente, "Último contacto" queda vacío y el nombre de WhatsApp no se actualiza.

## Lado intranet (hecho)
`POST /customers/from-bot` — ruta pública protegida con llave (`BotApiKeyGuard`, comparación en tiempo constante).

| Elemento | Detalle |
|---|---|
| Header | `x-api-key: <BOT_API_KEY>` (sin ella → 401) |
| Cuerpo | `{ "contact": "0991234567", "name": "Nombre de WhatsApp", "at": "2026-12-19T15:04:05Z" }` — `contact` obligatorio (cualquier formato; se normaliza a `+593…`); `name` **opcional**, máx. 120; `at` **opcional**, hora real del mensaje (ISO; si falta o es futura se usa "ahora"; el último contacto nunca retrocede) |
| Empresa | la fija la variable `BOT_COMPANY_ID` del servidor (si no está, responde 400; no adivina) |
| Respuestas | `{ok:true, created:true, id}` nuevo · `{ok:true, created:false, id, nameUpdated}` existente · `{ok:false, reason:'supplier'}` proveedor · `{ok:false, reason:'invalid_phone'}` teléfono inválido (<7 dígitos) |
| Concurrencia | cola por empresa + candado de base de datos: dos mensajes simultáneos nunca generan el mismo "Cliente N" (probado: 30 llamadas simultáneas desde 2 procesos) |
| Costo | 1 viaje a la base si el cliente existe |

Variables del servidor de la intranet: `BOT_API_KEY`, `BOT_COMPANY_ID` (**confirmar ambas en producción**).

## Lado bot / `kommo-agent` (por hacer)
Punto de enganche: `src/webhook/webhook.service.ts`, en el bloque `if (e.origen === 'cliente')`, junto a `contactSaver.registerIfNew`. Propuesta (nuevo `src/integrations/intranet/intranet.service.ts`):
- Variables: `INTRANET_URL` (ej. `https://…/`), `INTRANET_BOT_API_KEY` (la misma `BOT_API_KEY`).
- Enviar `{ contact: e.telefono, name: e.nombrePerfilWhatsapp }` en **cada mensaje del cliente** (solo `origen === 'cliente'`; nunca eco humano/IA).
- **No bloquear ni romper el 200 a Meta**: llamada en segundo plano, con tiempo máximo (~5 s) y captura de errores (igual que `guardar()`).
- Reintento corto (2–3 intentos) si falla la red/5xx; si sigue fallando solo loguear: el próximo mensaje del cliente lo corrige solo (la operación es idempotente).
- Si responde `reason: 'supplier'`, no hacer nada más.
- Opcional: guardar el `id` de cliente de la intranet en `contactos.datosExtra` para vincular ambos lados.
- Decidir qué hacer con `contact-saver` (hoy guarda en Google y PostgreSQL del agente): la intranet ya sincroniza Google Contacts al crear un cliente; evitar crear el contacto de Google dos veces.

## Pruebas que hacer al conectar
1. Número nuevo escribe → aparece "Cliente N" con `origin = BOT`, nombre de WhatsApp y Último contacto.
2. Mismo número vuelve a escribir → no se duplica, Último contacto se actualiza.
3. Cambia su nombre de WhatsApp → se actualiza; mensaje sin nombre → no lo borra.
4. Número de un proveedor → no se crea.
5. Intranet caída → el bot sigue recibiendo y respondiendo 200 a Meta.
6. Llave incorrecta → 401 (y el bot lo registra en el log).
7. Dos mensajes simultáneos de números nuevos → números consecutivos distintos.

## Google Contacts
Al crear un cliente por `from-bot` la intranet crea su contacto en Google en segundo plano: idempotente (guarda `googleContactId` apenas Google lo crea), 3 reintentos y error visible en el log (`❌ Google:`). Si el cliente ya existe pero no tiene `googleContactId`, el siguiente mensaje lo reintenta. Requiere `googleConnected` en la empresa.

## Seguridad del webhook (lado bot)
Definir `WHATSAPP_APP_SECRET` en el bot: valida `X-Hub-Signature-256` de Meta. Si el proveedor (Dualhook) no reenvía la firma, quitar la variable.

## Dato importante
Se desconoce qué sistema llamaba antes a `from-bot` (el bot viejo no está en estos repositorios). Al conectar el nuevo bot, **confirmar que el viejo ya no lo llama** para no duplicar.
