# Módulo: kardex (`src/kardex`)

Controla inventario y costo por **empresa + plataforma** en unidad `PROFILE_DAY` (perfil-día), con costo diario **promedio ponderado**.

## Modelo
- `CostItem` (uno por empresa+plataforma): `stock` (perfil-días) y `avgCost` (costo diario promedio).
- `KardexMovement`: `type` (`IN`, `OUT`, `ADJUST`), `refType` (compra, venta, renovación, reemplazo, ajuste, traslado…), `qty`, `unitCost`, `totalCost`, `stockAfter`, `avgCostAfter`, `accountId`, `saleId` (**solo los OUT de venta/traslado lo traen**).

## Funciones (`kardex.service.ts`)
| Función | Qué hace | Problema |
|---|---|---|
| `registerIn` | Entra stock y recalcula promedio ponderado | Si el stock resultante es ≤ 0 deja el promedio en 0 (K-06). Sin bloqueo (K-04) |
| `registerOut` | Saca stock al promedio actual; permite negativo solo en ventas | K-07 |
| `registerAdjustOut` | Ajuste de salida (opcional costo distinto) | puede distorsionar el promedio si se pasa costo (K-03 relacionado) |
| `registerCostCorrection` | Cambia `avgCost` sin mover stock | **K-03:** fija el promedio de la plataforma al costo de **una** cuenta |
| `resetStock` | Pone en 0 el stock positivo residual | uso poco claro, no auditar sin ver llamadas |
| `recalculateStock` | Cierra el stock actual y abre uno nuevo | pierde el historial de costos de otras cuentas |
| `getItems / getMovements` | Lectura para pantallas | — |

## Dónde se llama
Compra de cuenta (IN), renovación de cuenta (IN), venta/renovación de venta (OUT), vaciar (IN), traslado (IN+OUT), editar cuenta (IN/ADJUST), inactivar/reactivar/eliminar (ADJUST/IN), perfiles (IN/ADJUST), reemplazos (ADJUST/IN/OUT), corrección de costo (ajuste de promedio), importaciones.

## Estado real de los datos (empresa 2)
- 14 ítems de costo; stock del kardex muy superior al físico (K-01), costos promedio casi 0 (K-02).
- 15.522 movimientos; ningún salto de stock inconsistente entre movimientos consecutivos (la **aritmética interna es consistente**, el problema es el **modelo**).
- Traslados: 1.055 pares IN/OUT.

## Propuesta de rediseño (a aprobar)
Ver `../00-modelo-de-negocio.md` §5. Resumen: costo **por lote (cuenta)**, inventario **calculado**, **tramos de servicio** por venta (la venta se costea con las cuentas que realmente la sirvieron) y **pérdidas por causa** (no vendido, caída, recuperado por reembolso). Alternativa: mantener promedio ponderado con baja diaria de días vencidos, bloqueo por fila y corrección de costo por lote.

## Plan de cuadre (primer paso al corregir)
1. Calcular el **inventario teórico** por plataforma desde las cuentas.
2. Comparar con `CostItem.stock` y generar la tabla de diferencias.
3. Clasificar la diferencia (días vencidos no vendidos, ajustes erróneos, duplicados).
4. Decidir tratamiento contable y reconstruir (en la rama de BD, con simulación).

## Entradas de compras: modelo de lotes (2026-12-24) — SOLO lado de compras
Cada compra de una cuenta (la inicial y cada renovación) es un **lote**. Un lote entra al kardex con **perfiles × días que le quedan al registrarlo** = `max(0, fin − max(inicio, día de registro))`; lo que ya pasó antes de registrarla se pierde (comprada el 1-ene con corte 31-ene y registrada el 10-ene → entran los 21 días del 10 al corte; el día en que se registra no es el día de compra). El costo diario del lote no cambia por registrar tarde (`costo ÷ perfiles ÷ días totales`). Es lo que ya contaba el sistema (corte − hoy), ahora igual en todas las rutas.

**Una sola función** (`streaming-account/account-entries.util.ts`, `postEntryDelta`): cada operación de compras arma los lotes **antes y después** y publica en el kardex **solo la diferencia** (misma cantidad y costo → nada; mismo costo → entrada o ajuste de salida por la diferencia; costo distinto → sale lo anterior a su costo y entra lo nuevo al suyo, valor exacto). Reemplaza los `registerIn`/`ADJUST` sueltos de cada servicio:
| Operación | Qué hace en el kardex |
|---|---|
| Comprar (y reciclar una cuenta eliminada) | entra el lote inicial (`ACCOUNT_PURCHASE`) |
| Renovar | entra el lote de la renovación (`ACCOUNT_RENEWAL`) |
| Corregir / deshacer la última renovación | diferencia del lote / sale el lote (`ACCOUNT_RENEWAL`) |
| Editar fechas o período (compra vigente; cadena de renovaciones) | diferencia de todos los lotes afectados (`ACCOUNT_UPDATE`) |
| Cambiar de plataforma | salen los lotes de la anterior y entran en la nueva (`ACCOUNT_UPDATE`) |
| Cuenta INACTIVA (renovar/editar) | no mueve el kardex: ya no está en el inventario; al reactivar entra con lo que le quede |
Se guarda el **día de registro** (día del usuario, no UTC) en `streaming_accounts.registered_on` y `account_renewals.registered_on` (migración `20261223120000_registro_y_ajustes_de_compras`; las existentes se rellenan con su fecha de creación en hora de Ecuador).

**Pendiente conocido:** el importador de cuentas por CSV (`streaming-import/account-importer.service.ts`) todavía mete el período completo (`perfiles × durationDays`) y no usa `postEntryDelta`; es la causa de las cuentas de la carga inicial de marzo. Va con las ventas (importa ambas cosas), así que se alinea en el módulo de salidas; mientras tanto el cuadre detectará lo que entre por ahí.

**Fuera de este paso (no se tocó):** ventas, traslados, salidas, pérdidas, `addProfile/removeProfile` (módulo de perfiles), inactivar/reactivar/eliminar (bajas), corrección de costo retroactiva (K-03) y el decaimiento del stock (K-01). Siguen con el promedio ponderado por plataforma.

## Cuadre de compras ↔ kardex (pantalla "Cuadre compras")
`GET /kardex/purchases-reconciliation` (`KARDEX:READ`; filtros `reason`, `platformId`, `q`, `page`) compara, por cuenta ACTIVE/EXPIRED, lo que debería haber entrado según sus lotes con lo que el kardex registró (compra, renovación, edición, perfiles, reemplazo y ajustes manuales **del ciclo actual** de la cuenta; ventas/traslados/bajas/corrección de costo quedan fuera). Causas: `RENEWED_BEFORE` (el kardex tiene más renovaciones que las que la cuenta recuerda: se renovó con el sistema anterior), `ONE_DAY` (diferencia ≤ perfiles) y `REVIEW`. Orden fijo por diferencia absoluta.
**Ajuste de apertura manual** (decisión del dueño: las cuentas que ya descuadran se acoplan **una por una y a mano**, sin tocar el histórico solos): `POST /kardex/purchases-reconciliation/:accountId/adjust` (`STREAMING_ACCOUNTS:UPDATE`, nota opcional) deja la cuenta cuadrada con **un** movimiento manual (`MANUAL_ADJUST`, al valor que sobra/falta) y un registro en `account_entry_adjustments` (esperado, kardex, ajuste, nota, quién, cuándo). Serializado por cuenta (dos ajustes a la vez: solo uno se aplica). Front: página "Cuadre compras" (menú), chips por causa, plataforma, búsqueda, resumen y botón "Ajustar" con confirmación.

### Medición inicial (2026-12-23, rama de desarrollo, empresa 2, 950 cuentas activas+vencidas)
Con el día de registro en hora local: **409 cuadran, 6 difieren ≤ 1 día, 535 no cuadran** (la primera medición con `created_at` UTC mostraba 105 de ±1 día: era un artefacto de zona horaria). Las 535 se explican por:
1. **Renovadas con el sistema anterior (287 cuentas, +100.066 perfil-días, $2.052):** el kardex tiene cada renovación pero la cuenta solo conservaba la última compra (renovar pisaba fecha y costo). No se pueden reconstruir los lotes viejos.
2. **Carga inicial del 29-mar (210 cuentas nunca renovadas, +61.462 perfil-días, $2.204):** entraron con el período completo, no con los días restantes (p. ej. Crunchyroll #859: 6 perfiles, 365 días, comprada el 4-ene y cargada el 29-mar → entró 2.190, debía entrar 1.686; sobran los 84 días ya pasados × 6). Infla stock y valor del inventario; **no cambia el costo diario**.
3. **Otras (47 cuentas, +16.661 perfil-días, $834):** ediciones y ajustes de perfiles del sistema anterior.
`scripts/cuadre-compras-kardex.js` (solo lectura, solo desarrollo) genera el mismo cuadre desde la consola y un CSV; el archivo para revisar a mano quedó en `~/Proyectos/piensa3ro/cuadre-compras-kardex.csv`.
**Pruebas:** `scripts/verificar-compras-kardex.js` (41: regla de lote, comprar con fecha pasada/futura/vencida, renovar, corregir/deshacer, editar fechas con cadena, cambio de plataforma, inactiva, detectar y ajustar (sobra y falta), causa "renovada antes", concurrencia, ciclo de una cuenta reciclada, stock = suma de movimientos).
