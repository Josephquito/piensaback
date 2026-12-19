# Plan de corrección (por módulos, en el orden del flujo del negocio)

## Fase 0 — Preparar el entorno seguro
1. Crear una **rama de Neon** (copia de producción) y un `.env.dev` apuntando a ella. *(Lo crea el dueño en la consola de Neon; no hay CLI instalada.)*
2. Trabajar en la rama de git `auditoria-correcciones` (ya creada, sin commits).
3. Montar **pruebas automáticas** (hoy hay 0): una base de pruebas con datos mínimos y un conjunto de **consultas de invariantes** (ver `00-modelo-de-negocio.md` §3) que se ejecutan antes y después de cada cambio.
4. Congelar un respaldo (`pg_dump`) previo a cualquier script de datos.

## Fase 1 — Decisiones que desbloquean todo
- Decisiones D-1 a D-6 de `00-modelo-de-negocio.md` §7. Pendientes: D-5 (ventas pausadas: ¿activas o en reposición?) y D-7 (lista final de acciones del operador). Decididas: D-1 modelo derivado del estado, D-2 ventana de 15 días, D-3 costo por tramos, D-4 costo 0 y obsequios, D-6 flujo simple de cuenta caída.
- Ya decididas: varias ventas de la misma plataforma por cliente, pausa sin tope, precio 0 = obsequio, bitácora total, motivo en toda venta cerrada.

## Fase 2 — Orden de corrección (flujo del negocio)
| # | Módulo | Qué se corrige | Hallazgos |
|---|---|---|---|
| 1 | Clientes (entrada) | Normalizar teléfono, definición de estado, `lastPurchaseAt` calculado, duplicados, bot | C-01, C-03, C-05, C-06, C-07 |
| 2 | Cuentas (compra) | Alta, renovación, edición y baja con kardex coherente; flujo único "cuenta caída" (reposición, reembolso, pérdida, compra de reposición); snapshots | A-01…A-09, K-05 |
| 3 | Kardex | Modelo de costo, cuadre del stock, corrección de costo, bloqueo de concurrencia | K-01…K-10 |
| 4 | Ventas | Invariantes de perfil/venta, una sola regla de renovar/reanudar, reemplazo unificado (traslado = vaciar+nueva), eventos de venta | V-01…V-12 |
| 5 | Saldos y reembolsos | Libro de saldo del cliente, uso en compras, reembolso con registro | C-02, V-09 |
| 6 | Reportes y campañas | Ingresos/utilidad confiables, zona horaria, renovación | R-01…R-05 |
| 7 | Plataforma | Bitácora general (qué/quién/cuándo/antes-después), pruebas, límite de login, borrado seguro de empresa | S-01…S-08 |

## Fase 3 — Datos históricos (solo tras aprobar cada script)
Cada limpieza = script con modo simulación (`--dry-run`), reporte previo/posterior y respaldo:
1. Pausas fantasma (V-01) → cerrar o vencer según la regla elegida.
2. Clientes en dos cuentas / perfiles con 2+ ventas vivas (V-03, V-04).
3. Snapshots de email (A-01) y `lastPurchaseAt` (C-03).
4. Reconstrucción del kardex y de `costAtSale` de las 1.145 ventas con costo 0 (K-02).
5. Enlazar renovaciones históricas (`renewedFromSaleId`) por inferencia con revisión.

## Cómo se documenta al corregir
Cada módulo corregido: (1) cambia el estado en `01-hallazgos.md`, (2) se actualiza `modulos/<módulo>.md` (qué hace ahora cada función y su prueba), (3) se anota en un registro de cambios (`CHANGELOG-correcciones.md`).
