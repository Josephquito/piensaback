-- El origen del cliente ya no se elige: lo detecta el sistema (MANUAL = creado en la intranet, BOT = creado por el bot).
CREATE TYPE "CustomerOrigin" AS ENUM ('MANUAL', 'BOT');

ALTER TABLE "customers" ADD COLUMN "origin" "CustomerOrigin" NOT NULL DEFAULT 'MANUAL';

-- Los que creó el bot quedaron marcados con source_note = 'BOT'
UPDATE "customers" SET "origin" = 'BOT' WHERE "source_note" = 'BOT';

-- El origen que se elegía a mano (Facebook, Instagram, conocido…) NO se pierde: pasa a texto histórico.
ALTER TABLE "customers" ALTER COLUMN "source" TYPE TEXT USING "source"::text;
ALTER TABLE "customers" RENAME COLUMN "source" TO "legacy_source";
ALTER TABLE "customers" RENAME COLUMN "source_note" TO "legacy_source_note";

DROP TYPE "CustomerSource";
