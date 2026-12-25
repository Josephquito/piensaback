-- Día en que se REGISTRÓ cada compra (día del usuario, no UTC): de ahí cuentan los días que entran al inventario.
-- Las cuentas/renovaciones existentes se rellenan con su fecha de creación en hora de Ecuador.
ALTER TABLE "streaming_accounts" ADD COLUMN "registered_on" DATE;
UPDATE "streaming_accounts"
   SET "registered_on" = (("created_at" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Guayaquil')::date;
ALTER TABLE "streaming_accounts" ALTER COLUMN "registered_on" SET NOT NULL;
ALTER TABLE "streaming_accounts" ALTER COLUMN "registered_on" SET DEFAULT CURRENT_DATE;

ALTER TABLE "account_renewals" ADD COLUMN "registered_on" DATE;
UPDATE "account_renewals"
   SET "registered_on" = (("created_at" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Guayaquil')::date;
ALTER TABLE "account_renewals" ALTER COLUMN "registered_on" SET NOT NULL;
ALTER TABLE "account_renewals" ALTER COLUMN "registered_on" SET DEFAULT CURRENT_DATE;
