-- DropForeignKey
ALTER TABLE "public"."streaming_sales" DROP CONSTRAINT "streaming_sales_account_id_fkey";
-- DropForeignKey
ALTER TABLE "public"."streaming_sales" DROP CONSTRAINT "streaming_sales_profile_id_fkey";

-- AlterTable: agregar columnas nullable primero, y volver accountId/profileId opcionales
ALTER TABLE "streaming_sales" ADD COLUMN     "account_email_snapshot" TEXT,
ADD COLUMN     "profile_no_snapshot" INTEGER,
ALTER COLUMN "account_id" DROP NOT NULL,
ALTER COLUMN "profile_id" DROP NOT NULL;

-- Rellenar snapshot con los datos actuales de cada venta existente
UPDATE "streaming_sales" s
SET "account_email_snapshot" = a.email,
    "profile_no_snapshot" = p."profile_no"
FROM "streaming_accounts" a, "account_profiles" p
WHERE s."account_id" = a.id AND s."profile_id" = p.id;

-- Ahora sí, poner NOT NULL ya que todas las filas quedaron rellenas
ALTER TABLE "streaming_sales" ALTER COLUMN "account_email_snapshot" SET NOT NULL;
ALTER TABLE "streaming_sales" ALTER COLUMN "profile_no_snapshot" SET NOT NULL;

-- AddForeignKey
ALTER TABLE "streaming_sales" ADD CONSTRAINT "streaming_sales_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "streaming_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "streaming_sales" ADD CONSTRAINT "streaming_sales_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "account_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;