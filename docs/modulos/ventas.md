# Módulo: ventas (`src/streaming-sales`)

Gestiona la venta de un perfil a un cliente y todo su ciclo de vida: crear, editar, renovar, vaciar, pausar/reanudar, reembolsar, trasladar y el cron de vencimientos.

## Modelo y estados
`StreamingSale`: `salePrice`, `saleDate`, `daysAssigned`, `cutoffDate` (= `saleDate + daysAssigned`), `costAtSale`/`dailyCost` (congelados al vender), `status`, `renewalStatus`, `pausedAt/pausedDaysLeft/creditAmount/creditRefunded`, `accountId/profileId` (opcionales, `SetNull`) y snapshots `accountEmailSnapshot/profileNoSnapshot`.

Estados de venta (`SaleStatus`):
| Estado | Significado hoy | Cómo se llega |
|---|---|---|
| `ACTIVE` | vigente | crear, renovar, reanudar |
| `EXPIRED` | su fecha de corte pasó (cuenta aún activa) | cron diario |
| `PAUSED` | detenida; guarda días restantes y crédito | pausa manual, inactivar cuenta, cron de cuenta vencida |
| `CLOSED` | terminada (**sin motivo guardado**: renovada, vaciada, reembolsada o cuenta eliminada) | vaciar, renovar (cierra la anterior), reembolso, eliminar cuenta |

## Funciones
### `streaming-sales.service.ts`
| Función | Qué hace | Efectos | Hallazgos |
|---|---|---|---|
| `create` | Vende un perfil `AVAILABLE`; calcula corte; si ya venció nace `EXPIRED` | kardex **OUT** (días × costo promedio) → fija `dailyCost/costAtSale`; perfil→`SOLD`; `customer.lastPurchaseAt = saleDate`; emite `sale.created` (campañas) | K-02, K-04, C-03, S-05 |
| `findAll / findOne` | Lista/consulta ventas con cliente, plataforma, cuenta, perfil | solo lectura | — |
| `update` | Edita cliente, precio, fecha, días, notas de una venta `ACTIVE/PAUSED` | recalcula corte y `costAtSale`; **no** toca kardex ni `lastPurchaseAt` | K-09, V-11 |
| `empty` (vaciar) | Cierra la venta y libera el perfil (o lo bloquea si la cuenta está vencida/inactiva) | venta→`CLOSED`; kardex **IN** de los días no usados; borra crédito si estaba pausada | V-09, K-10, V-03 |
| `renew` | Cierra la venta actual y crea otra en el mismo perfil | kardex OUT de la nueva; **no** devuelve los días no usados de la anterior; actualiza `lastPurchaseAt` | V-05, K-05 |
| `updateRenewalStatus` | Marca manualmente `PENDING/SENT` | — | V-08 |

### `streaming-sale-pause.service.ts`
| Función | Qué hace | Hallazgos |
|---|---|---|
| `pause` | Solo `ACTIVE`: `pausedDaysLeft = díasRestantes`, `creditAmount = precio/días × díasRestantes` | V-01 |
| `resume` | Solo `PAUSED` con cuenta viva: `corte = hoy + pausedDaysLeft` | V-06 |

### `streaming-sale-refund.service.ts`
| Función | Qué hace | Hallazgos |
|---|---|---|
| `refund` | Solo `PAUSED` con crédito: suma `creditAmount` a `customer.balance`, cierra la venta, libera el perfil | C-02 (el saldo no se gasta) |
| `emptyAll(accountId)` | Cierra todas las ventas vivas de una cuenta y devuelve días al kardex | V-09 |

### `streaming-sale-transfer.service.ts`
| Función | Qué hace | Hallazgos |
|---|---|---|
| `transferProfile` | Mueve un perfil vendido a otra cuenta **de la misma plataforma** (destino activa con perfil libre). Solo ventas `ACTIVE/PAUSED` | kardex IN/OUT por los días restantes; actualiza snapshots; **no deja historial** (V-10, K-10) |

### `streaming-sale-scheduler.service.ts` (cron `0 5 * * *` UTC)
| Función | Qué hace | Hallazgos |
|---|---|---|
| `markExpiredSales` | `ACTIVE` con corte anterior a hoy y cuenta `ACTIVE` → `EXPIRED` + `renewalStatus=PENDING` | V-07, V-08 |
| `markPendingRenewal` | Las que vencen hoy → `PENDING`; las futuras en `PENDING` → `NOT_APPLICABLE` | V-07 |

## Reglas de negocio (decididas) que este módulo debe cumplir
- **Renovación (solo con la venta `ACTIVE`):** `nuevoCorte = corteActual + díasNuevos`; es una venta nueva (dinero y registro separados) enlazada a la anterior. Si la venta ya venció, es una **venta nueva** (a veces otro perfil u otra cuenta); para métricas, volver a comprar la misma plataforma poco después cuenta como renovación.
- **Una venta = un perfil.** Un cliente puede tener varias ventas de la misma plataforma.
- **Pausa solo por cuenta caída**, sin tope de duración; los días pausados son una deuda con el cliente.
- **Precio 0 = obsequio**, marcado como tal.
- **Reemplazo de cliente por traslado o por vaciar+nueva venta debe dar el mismo resultado:** misma duración restante, mismo precio, una sola venta viva por perfil, kardex equivalente.
- **Reembolso:** crédito del cliente (saldo) usable en compras; con registro de movimiento.

## Pendiente de corregir
V-01 … V-12 (ver `../01-hallazgos.md`). Orden sugerido: V-04 (invariantes) → V-05/V-06 (renovar y reanudar con una sola regla) → V-03 (reemplazo unificado) → V-01/V-02 (limpiar pausas) → V-07/V-08 (cron) → V-10 (historial de traslados).
