ALTER TABLE "refunds"
  ADD CONSTRAINT refunds_verified_pair
  CHECK (
    ("verifiedAmountMinor" IS NULL) = ("verifiedCurrency" IS NULL)
    AND ("verifiedAmountMinor" IS NULL OR "verifiedAmountMinor" > 0)
  );

ALTER TABLE "refunds"
  ADD CONSTRAINT refunds_successful_is_verified
  CHECK ("status" <> 'SUCCESSFUL' OR "verifiedAmountMinor" IS NOT NULL);