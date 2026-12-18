-- Additive only: nullable columns, no defaults, no backfill. No existing row or column changes.
-- AlterTable
ALTER TABLE "devices" ADD COLUMN "kiosk_public_key" TEXT,
ADD COLUMN "kiosk_pairing_hash" TEXT,
ADD COLUMN "kiosk_pairing_expires_at" TIMESTAMP(3),
ADD COLUMN "kiosk_paired_at" TIMESTAMP(3),
ADD COLUMN "kiosk_enroll_until" TIMESTAMP(3),
ADD COLUMN "kiosk_info" JSONB;

-- AlterTable
ALTER TABLE "punches" ADD COLUMN "verify_method" TEXT;
