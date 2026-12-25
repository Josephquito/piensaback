-- Trazabilidad al reciclar una cuenta eliminada (ver docs/modulos/cuentas.md). Solo agrega una tabla.
CREATE TABLE "account_reactivation_history" (
    "id" SERIAL NOT NULL,
    "company_id" INTEGER NOT NULL,
    "account_id" INTEGER NOT NULL,
    "reactivated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reactivated_by_user_id" INTEGER,
    "deleted_at" TIMESTAMP(3),
    "previous_supplier_id" INTEGER,
    "previous_purchase_date" TIMESTAMP(3) NOT NULL,
    "previous_cutoff_date" TIMESTAMP(3) NOT NULL,
    "previous_total_cost" DECIMAL(12,4) NOT NULL,
    "previous_profiles_total" INTEGER NOT NULL,
    "previous_duration_days" INTEGER NOT NULL,
    "new_supplier_id" INTEGER,
    "new_purchase_date" TIMESTAMP(3) NOT NULL,
    "new_cutoff_date" TIMESTAMP(3) NOT NULL,
    "new_total_cost" DECIMAL(12,4) NOT NULL,
    "new_profiles_total" INTEGER NOT NULL,
    "new_duration_days" INTEGER NOT NULL,

    CONSTRAINT "account_reactivation_history_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "account_reactivation_history_account_id_idx" ON "account_reactivation_history"("account_id");
CREATE INDEX "account_reactivation_history_company_id_idx" ON "account_reactivation_history"("company_id");

ALTER TABLE "account_reactivation_history" ADD CONSTRAINT "account_reactivation_history_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "account_reactivation_history" ADD CONSTRAINT "account_reactivation_history_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "streaming_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "account_reactivation_history" ADD CONSTRAINT "account_reactivation_history_previous_supplier_id_fkey" FOREIGN KEY ("previous_supplier_id") REFERENCES "suppliers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "account_reactivation_history" ADD CONSTRAINT "account_reactivation_history_new_supplier_id_fkey" FOREIGN KEY ("new_supplier_id") REFERENCES "suppliers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
