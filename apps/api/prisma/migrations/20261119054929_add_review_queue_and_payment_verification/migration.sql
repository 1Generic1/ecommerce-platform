-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "needsReview" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "reviewReason" TEXT;

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "verifiedAmountMinor" INTEGER,
ADD COLUMN     "verifiedCurrency" TEXT;

-- AlterTable
ALTER TABLE "webhook_events" ADD COLUMN     "reference" TEXT;

-- CreateIndex
CREATE INDEX "orders_needsReview_idx" ON "orders"("needsReview");
