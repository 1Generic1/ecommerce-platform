-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "restockLines" JSONB;

-- CreateIndex
CREATE INDEX "refunds_status_idx" ON "refunds"("status");
