-- This is an empty migration.-- An order under review must always carry the reason it was flagged.
-- resolveReview() matches on reviewReason, so a flag with no reason
-- would be unresolvable through the admin path.
ALTER TABLE "orders"
  ADD CONSTRAINT orders_review_reason_required
  CHECK (NOT "needsReview" OR "reviewReason" IS NOT NULL);