# Punto de partida de las invariantes

Resultado de `scripts/invariantes.js` (solo lectura) sobre la **rama de desarrollo de Neon** (copia de producción), empresa 2 "Jotavix", 2026-12-16. Se vuelve a ejecutar después de cada corrección; lo esperado es 0 violaciones.

Uso: `cd back && set -a; . ./.env.dev; set +a; node scripts/invariantes.js 2`

| Invariante | Chequeo | Violaciones |
|---|---|---|
| I-1 | Perfil `SOLD` sin venta viva | 0 |
| I-1 | Perfil `AVAILABLE` con venta viva | 110 |
| I-1 | Perfil con 2+ ventas vivas | 310 |
| I-2 | Venta `PAUSED` cuya cuenta está `ACTIVE` (la pausa solo debería existir por cuenta caída) | 91 |
| I-2 | `PAUSED` con otra venta viva del mismo cliente+plataforma creada después de pausarse (posible reemplazo duplicado) | 284 |
| I-3 | Venta con corte ≠ fecha + días (sin pausa) | 159 |
| I-5 | Venta con costo 0 en cuenta con costo > 0 | 520 |
| I-5 | Costo mayor al precio (con precio > 0; revisar) | 25 |
| V-01 | Venta `PAUSED` con 0 días (pausa fantasma) | 307 |
| V-07 | Venta `ACTIVE` con corte anterior a hoy | 0 |
| A-01 | Snapshot de email distinto al actual | 584 |
| C-03 | `lastPurchaseAt` distinto al máximo real | 66 |
| C-03 | `lastPurchaseAt` sin ventas | 178 |
| I-6 | Reembolsada con crédito vacío | 0 |
| I-8 | Ventas `CLOSED` (aún sin motivo guardado) | 4.233 |
| I-4 | Plataformas con stock del kardex > 2× el físico | 12 |

Tras el módulo clientes (rama de BD de desarrollo): **C-03 distinto al máximo real: 66 → 0**. Los demás pertenecen a módulos posteriores y no cambian aún. `lastPurchaseAt` sin ventas (178) no se toca (puede ser dato histórico real): está en la lista de revisión.

Hallazgo nuevo: **91 ventas `PAUSED` en cuentas que están activas**. Como la pausa solo se usa por cuenta caída, son pausas olvidadas (la cuenta volvió pero la venta no se reanudó) y hay que revisarlas una por una.
