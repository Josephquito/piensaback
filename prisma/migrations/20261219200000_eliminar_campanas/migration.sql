-- Se elimina el módulo de campañas (no se usa en la intranet).
-- IRREVERSIBLE: borra las tablas campaigns y campaign_contacts con todo su contenido.
ALTER TABLE "public"."campaign_contacts" DROP CONSTRAINT "campaign_contacts_campaign_id_fkey";
ALTER TABLE "public"."campaign_contacts" DROP CONSTRAINT "campaign_contacts_customer_id_fkey";
ALTER TABLE "public"."campaigns" DROP CONSTRAINT "campaigns_company_id_fkey";
DROP TABLE "public"."campaign_contacts";
DROP TABLE "public"."campaigns";
DROP TYPE "public"."CampaignContactStatus";
DROP TYPE "public"."CampaignSegment";
DROP TYPE "public"."CampaignStatus";
