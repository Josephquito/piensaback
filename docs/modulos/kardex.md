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
