-- Se elimina el saldo del proveedor. El "histórico de compras" ahora se CALCULA desde las
-- cuentas asignadas (suma de total_cost, primera/última compra, cuentas activas).
-- IRREVERSIBLE: borra el valor guardado en suppliers.balance.
ALTER TABLE "suppliers" DROP COLUMN "balance";
