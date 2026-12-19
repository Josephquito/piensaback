# 08 · Despliegue a producción (guía paso a paso)

Cambios que se cargan: 3 migraciones (`customer_whatsapp_name`, `customer_origin_auto`, `customer_last_contact`), back y front de la rama `main`.
Revisión previa (solo lectura sobre producción, 2026-12-19): producción solo difiere de desarrollo en lo que cambian esas 3 migraciones; las 15 anteriores ya están aplicadas.

## Conceptos
- **Migración**: un archivo SQL en `prisma/migrations/` que cambia la estructura de la base. `prisma migrate deploy` ejecuta **solo las pendientes**, en orden, y las anota en la tabla `_prisma_migrations`. No borra ni inventa nada fuera de lo que dice el SQL.
- **La base y el código tienen que cambiar juntos**: una migración renombra `source` → `legacy_source`. El back viejo busca `source` y falla; el back nuevo busca `legacy_source` y falla si no se migró. Por eso se hace todo seguido, en un momento tranquilo.

## Antes (no saltarse)
1. **Respaldo**: Neon → proyecto → *Branches* → crear rama nueva a partir de la rama de producción (copia instantánea; ponle nombre con la fecha, ej. `respaldo-2026-12-19`). Es el "volver atrás" si algo sale mal.
2. **Variables del servidor del back** (en el panel donde está desplegado): `BOT_COMPANY_ID=2` (¡tu empresa real es la 2; un valor 1 mandaría los clientes del bot a la empresa de pruebas!), `BOT_API_KEY`, `JWT_SECRET`, `DATABASE_URL`.
3. **URL para migrar**: si `DATABASE_URL` contiene `-pooler` en el host, para el comando de migración usa la URL **sin** `-pooler` (la directa, la copias de Neon con "Connection pooling" desactivado). Las migraciones usan candados que el pooler puede bloquear.
4. Comando de arranque del back: el build deja el archivo en `dist/src/main.js` (no `dist/main.js`, que es lo que dice `npm start`). Confirma que tu servidor ejecuta la ruta correcta.
5. Elegir un momento con poco uso (hay unos segundos de errores entre migrar y que arranque el back nuevo).

## El despliegue
1. **Ver qué falta** (no cambia nada):
   `cd back && DATABASE_URL="<url directa de producción>" npx prisma migrate status` → debe listar exactamente las 3 migraciones pendientes.
2. **Aplicar la base**:
   `DATABASE_URL="<url directa de producción>" npx prisma migrate deploy`
   Tarda segundos. Debe terminar con "All migrations have been successfully applied".
3. **Inmediatamente** desplegar el back (`main`) y el front (`main`, `ng build` de producción).
4. Reiniciar el back si el servicio no lo hace solo.

## Comprobar después
- `npx prisma migrate status` → "Database schema is up to date".
- Entrar al sistema, listar clientes (deben verse las columnas Último contacto y Creado en), abrir un cliente, crear uno de prueba y borrarlo.
- Ver que la lista de cuentas y ventas siguen abriendo (la autenticación cambió y afecta a todo).
- `node scripts/invariantes.js` apuntando a producción (solo lectura) y comparar con `docs/04-baseline-invariantes.md`.

## Después, con calma (datos; cada uno con simulación primero)
Los scripts de `scripts/` se niegan a escribir en producción por seguridad; se hace una vez, con tu autorización explícita y el respaldo hecho:
1. `clientes-datos.js` — normaliza ~717 teléfonos y corrige ~66 fechas de última compra.
2. `clientes-whatsapp-nombre.js` — rellena nombres de WhatsApp (~900).
3. `clientes-ultimo-contacto.js` — rellena último contacto desde el agente.

## Si algo sale mal
- **No hay "deshacer" automático** de una migración. Opciones: (a) arreglar hacia adelante (lo normal si el fallo es de código); (b) restaurar desde la rama de respaldo de Neon (se pierde lo escrito después del respaldo).
- Por eso el respaldo del paso 1 es obligatorio y por eso se hace en un horario tranquilo.
