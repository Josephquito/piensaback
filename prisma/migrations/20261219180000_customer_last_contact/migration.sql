-- Última vez que el cliente nos escribió (lo actualiza el bot en cada mensaje).
ALTER TABLE "customers" ADD COLUMN "last_contact_at" TIMESTAMP(3);
