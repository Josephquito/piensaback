# 06 · Rendimiento: el "sistema de agilidad" (patrón para todos los módulos)

Medido primero en **clientes** (2026-12-19). Aplicar la misma receta a cuentas, ventas, kardex, etc.

## 1. La idea central
**Lo que cuesta no es la base de datos, es cada viaje a ella.** Con la app en local y la base en Neon, un viaje de ida y vuelta cuesta ~150–200 ms. Las consultas en sí tardan 0,3–2,3 ms (comprobado con `EXPLAIN ANALYZE`). Por eso:

> Rendimiento = **número de viajes en fila** × ~150 ms. Se optimiza reduciendo viajes, no afinando índices.

(En producción, si app y base están en la misma región, el viaje baja a pocos ms y el problema casi desaparece; igual conviene tener el patrón porque no cuesta nada.)

## 2. Resultados en clientes (HTTP de extremo a extremo, mediana)
| Petición | Antes | Después |
|---|---|---|
| `GET /customers` (lista 50) | 2254 ms | **376 ms** |
| buscar `?search=` | 2325 | **309** |
| filtro estado `ACTIVE` | 2448 | **477** |
| `GET /customers/next-number` | 1588 | **417** |
| detalle `/:id` | 2269 | **353** |
| perfil 360 | 2320 | **451** |
| historial | 2457 | **458** |

Por operación en el servicio (viajes en fila): listar 5→1 (conteo en paralelo), detalle 4→1, crear 3-4→1, editar 4→1, mensaje del bot de cliente existente 3→1, perfil 6→1 (3 en paralelo), historial 5→1.

## 3. De dónde salía el tiempo (hallazgo más grande)
Cada petición revalidaba al usuario **dos veces** (el guard global y el `@UseGuards(JwtAuthGuard)` del controlador), con 3 consultas cada una (usuario, permisos, nombres de permisos), más 1 de `CompanyScopeGuard` para la empresa. **~7 viajes (~1,2 s) antes de ejecutar nada.** Ahora:
- `JwtStrategy.validate`: **1 consulta** SQL (usuario + permisos + validez de la empresa del header `x-company-id`).
- `JwtAuthGuard`: si `req.user` ya existe no vuelve a validar.
- `CompanyScopeGuard`: usa el resultado de esa consulta (`user.companyAccess`); si no vino, cae a la validación completa.
- Seguridad intacta: sigue revalidándose en la base en **cada** petición (un permiso revocado o usuario bloqueado rige de inmediato). Prueba: `scripts/verificar-auth.js` (26 casos, restaura todo).

## 4. Receta (checklist para cada módulo)
1. **Medir antes**: `PRISMA_LOG_QUERIES=1` imprime cada SQL con su duración; `scripts/medir-rendimiento.js` mide viajes y tiempo por operación del servicio; `http-tiempos.js` (HTTP). Contar viajes primero.
2. **Una consulta por operación de lectura**: unir con `JOIN` / `LEFT JOIN LATERAL` y agregar con `json_agg` en vez de pedir relaciones aparte. Ver `customers/customers.queries.ts`.
3. **Lo independiente, en paralelo** con `Promise.all` (ej. página de filas + `COUNT(*)`; cliente + ventas). Se espera un viaje, no dos.
4. **Escrituras calientes = una sola sentencia** con `INSERT … RETURNING` / `UPDATE … WHERE id AND company_id RETURNING` / `DELETE … RETURNING`. El ORM envuelve cada escritura en `BEGIN`/`COMMIT` y suele hacer un `find` antes (3–4 viajes). 0 filas = 404; código `23505` = duplicado; `23503` = tiene datos asociados.
5. **Prisma con `relationLoadStrategy: 'join'`** (preview `relationJoins`, activada en el schema) cuando conviene seguir con el ORM: trae las relaciones en una sola consulta.
6. **Lo que no es de la respuesta va en segundo plano** (sincronizar con Google: `.catch(() => null)` sin `await`).
7. **Conteos solo de las filas devueltas** (`LATERAL` por fila de la página, no `GROUP BY` sobre toda la tabla). El `COUNT` total solo une tablas si hay filtro por estado.
8. **Seguridad del SQL a mano**: todo valor del usuario va como parámetro; lo único interpolado son columnas de una **lista blanca** (orden); escapar `\ % _` en `LIKE`; evitar `\s`/`\d` dentro de plantillas (usar `[[:space:]]`, `[0-9]`).
9. **Índices solo si `EXPLAIN ANALYZE` lo pide.** Hoy (8.315 clientes) todo es <3 ms sin índices extra. Si la tabla pasa de ~50 000 filas y la búsqueda de texto supera ~50 ms: `pg_trgm` + índice GIN sobre `name`, `whatsapp_name`, `contact`. Si el listado se hace muy profundo, paginar por cursor (`WHERE id > último`) en vez de `OFFSET`.
10. **Después de reescribir**: repetir todas las pruebas del módulo (resultados idénticos) y volver a medir.

## 5. Frente (percepción de velocidad)
- Búsqueda con retardo de 350 ms, **Enter** busca al instante, **Esc** limpia.
- Respuestas viejas se descartan (contador `loadSeq`): si escribes rápido nunca aparece el resultado de una búsqueda anterior.
- Al recargar se **conserva la tabla** (atenuada) en vez de vaciarla; esqueleto solo en la primera carga.
- Cabecera fija, paginación con primera/última, rango "1–50 de 8.315".

## 6. Pendiente / notas
- Neon puede **suspender** la base tras inactividad: la primera petición después puede tardar 1–3 s. No es un problema del código (considerar desactivar el autosuspend o un ping).
- Usar el pooler de conexiones de Neon (`-pooler` en la URL) en producción si hay varias instancias.
- Aplicada a: clientes, plataformas, proveedores, la lista de cuentas (1.276 → ~185 ms y 1,16 MB → 29 KB de JSON por carga, paginando en el servidor) la edición de cuentas (`update`: datos sueltos 5–8 → 2 viajes, ~1,3 s → ~0,33 s) y la compra de cuentas (`create`: 13→9 viajes, 1985→1377 ms; reciclar 14→11, 2193→1649 ms; lo que queda es sobre todo kardex) (listar con estadísticas por `LEFT JOIN LATERAL`; editar 3→1 y eliminar 2→1 viajes; listado paginado + `options` liviano). Pendiente: cuentas, ventas, kardex, reportes. Los guards ya benefician a **todos** los módulos.
