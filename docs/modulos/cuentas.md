# Módulo: cuentas (`src/streaming-account`)

Compra y mantenimiento de las cuentas que se revenden: alta, edición, renovación, reemplazos, inactivar/reactivar, perfiles, corrección de costo y eliminación.

## Modelo
`StreamingAccount`: plataforma, proveedor, `email/password`, `profilesTotal`, `durationDays`, `purchaseDate`, `cutoffDate` (= compra + días), `totalCost`, `status` (`ACTIVE`, `EXPIRED`, `INACTIVE`, `DELETED`). Sus perfiles (`AccountProfile`): `AVAILABLE`, `SOLD`, `BLOCKED`.
Costo diario por perfil = `totalCost / profilesTotal / durationDays` (`calcDailyCost`).

## Funciones
### `streaming-accounts.service.ts`
| Función | Qué hace | Efectos | Hallazgos |
|---|---|---|---|
| `create` | Alta de cuenta (o **recicla** una `DELETED` con mismo email/plataforma); crea perfiles `AVAILABLE` | `supplier.balance -= totalCost`; kardex **IN** = `perfiles × díasRestantes` (si > 0) | K-05, A-05, A-09 |
| `findAll / findOne / findAllProfiles` | Consultas con perfiles y última venta | lectura (devuelve contraseñas) | A-08 |
| helpers (`calcDailyCost`, `daysRemainingByDate`, `isExpired`, …) | cálculos de fechas/costos | — | V-12 |

### `streaming-account-update.service.ts` — `update`
Edita email, clave, notas, proveedor, plataforma, fecha de compra, duración. Recalcula `cutoff = compra + duración` y estado; ajusta kardex por la diferencia de días (o saca/mete de plataforma si cambia). Si cambia el proveedor, mueve el saldo. **Prohíbe** cambiar `totalCost`/`cutoffDate` directamente. Hallazgos: A-06, K-05.

### `streaming-account-cost-correction.service.ts` — `correctCost`
Cambia `totalCost`: recalcula `dailyCost/costAtSale` de ventas `ACTIVE/PAUSED`, ajusta saldo del proveedor por la diferencia y llama a `registerCostCorrection`. **K-03:** pisa el costo promedio de toda la plataforma.

### `streaming-account-renewal.service.ts` — `renew`
Renueva la cuenta: nueva compra/duración/costo; si estaba `EXPIRED` vuelve a `ACTIVE`, desbloquea perfiles y reanuda ventas pausadas **conservando su corte original**. `supplier.balance -= nuevoCosto`; kardex IN = `perfiles × durationDays` (completo). Hallazgos: K-05, A-04, V-06.

### `streaming-account-replacement.service.ts`
| Función | Qué hace | Hallazgos |
|---|---|---|
| `replaceCredentials` | Guarda historial y cambia email/clave. **No actualiza snapshots** de ventas ni extiende días | A-01, A-02 |
| `replacePaid` | Nueva compra sobre la misma cuenta: cierra stock viejo, entra el nuevo, descuenta saldo del proveedor | A-02 (no es el caso real: el reemplazo es gratis) |
| `replaceFromInventory` | Mueve las ventas **ACTIVE** de la cuenta A a la B, inactiva A | A-03 |
Historial en `account_replacement_history` (por cuenta, no por cliente).

### `streaming-account-profiles.service.ts`
| Función | Qué hace | Hallazgos |
|---|---|---|
| `addProfile / removeProfile` | Agrega/quita un slot; kardex IN a costo 0 / OUT a promedio | K-08, A-06 |
| `inactivate` | Bloquea perfiles libres, **pausa las ventas ACTIVE** (con crédito), cuenta→`INACTIVE`, kardex ajuste | V-01, A-07 |
| `reactivate` | Solo si no está vencida: restaura perfiles, reanuda ventas pausadas (`corte = hoy + díasPausados`) | V-02 |

### `streaming-account-deletion.service.ts` — `remove`
Bloquea si hay ventas vigentes; cierra las vencidas, libera perfiles, da de baja del kardex lo disponible/bloqueado y marca `DELETED`. Hallazgo: A-05.

### `streaming-account-scheduler.service.ts` (cron `0 5 * * *` UTC)
`markExpiredAccounts` → `EXPIRED`; `pauseSalesOfExpiredAccounts` → pausa ventas `ACTIVE` de cuentas vencidas/inactivas (**crea las pausas fantasma**, V-01); `blockAvailableProfilesOfExpiredAccounts` → perfiles libres a `BLOCKED`. Hallazgo: V-07.

## Reglas de negocio (decididas)
- **Cuenta caída** tiene cuatro desenlaces (modelo §2.2): reposición gratis (puede traer más días, 28 → 30), reembolso del proveedor, pérdida sin garantía y compra de una cuenta de reposición. En la práctica hoy se elimina la cuenta y se compra otra sin registrar la pérdida; se propone una sola acción "cuenta caída" (modelo §6).
- Saldo del proveedor: baja prioridad (no se distingue contado/crédito/saldo).

## Pendiente
A-01 … A-09, K-03, K-05. Antes de corregir, decidir el modelo de costos (ver `../00-modelo-de-negocio.md` §5).
