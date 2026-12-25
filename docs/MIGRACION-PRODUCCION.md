# Pasar a producción: kardex por lotes (runbook)

Ensayado el 2026-12-24 en una copia de producción (rama Neon `ep-lucky-flower`, empresa 2): migración aplicada, 20 comprobaciones de integridad y 6 baterías de pruebas de operaciones en verde (comprar 71, editar 72, renovar 124, reemplazo 38, proveedores 63, lista 56).

## Antes
1. **Backup:** rama de respaldo en Neon desde producción. (Una migración, `quitar_saldo_proveedores`, es irreversible.)
2. Momento **sin actividad** (sin ventas ni bot escribiendo): el script bloquea el kardex mientras migra, pero las cuentas no.
3. Código nuevo desplegado (back y front) **después** de migrar el esquema, o con el back parado mientras se migra.

## Orden
1. `npx prisma migrate deploy` contra producción → 5 migraciones: `eliminar_campanas`, `quitar_saldo_proveedores`, `historial_reactivacion_cuentas`, `renovaciones_cuentas`, `registro_y_ajustes_de_compras`.
2. **Simulación** (no escribe): `node scripts/migrar-kardex-a-lotes.js --company <id> --allow-prod` con `CONFIRMO_PRODUCCION=SI`. Revisar el informe y `migracion-kardex-simulacion.csv`.
3. **Aplicar:** igual + `--apply`. Una sola transacción; si algo no cuadra se cancela todo. El kardex viejo queda en el esquema `archivo` (`archivo.kardex_movements`, `archivo.cost_items`).
4. **Comprobar:** `node scripts/verificar-migracion-kardex.js <id>` → debe dar 0 fallos.
5. Desplegar el back/front nuevos y reiniciar.

## Qué hace el script
- Recupera las renovaciones del sistema anterior desde el kardex (621 en el ensayo) y las guarda en `account_renewals`; la cuenta queda con su compra inicial (desde que entró al sistema hasta la 1.ª renovación). Las 29 cuentas con marcas (`ULTIMA_NO_COINCIDE`, `DIAS_NO_ENTEROS`, `CADENA_ANTES_DE_ENTRAR`) tienen historial aproximado, no el corte.
- Deja el kardex en cero y entra la **apertura** como si todo hubiera entrado hoy: por cuenta ACTIVE, perfiles × días que le quedan − lo vendido, al costo diario de su compra vigente. `registered_on` = hoy.
- Se niega a correr si la empresa ya fue migrada, si faltan migraciones de esquema o si el kardex cambió entre la simulación y el apply.
- Producción exige `--allow-prod` **y** `CONFIRMO_PRODUCCION=SI`.

## Deshacer
Restaurar la rama de respaldo. (El kardex viejo también queda en `archivo`, pero las cuentas y renovaciones ya modificadas solo vuelven con el backup.)
