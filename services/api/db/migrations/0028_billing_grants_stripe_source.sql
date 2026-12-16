-- Web checkout purchases (Stripe) are a grant source next to RevenueCat. Widens the
-- billing_grants.source check to allow 'stripe'. Runs on every deploy: the check is swapped
-- only while it does not allow 'stripe' yet, so later runs change nothing.
-- Mirrored in services/api/src/lib/billingStore.ts (BILLING_DDL).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'billing_grants'::regclass
      AND conname = 'billing_grants_source_check'
      AND pg_get_constraintdef(oid) LIKE '%stripe%'
  ) THEN
    ALTER TABLE billing_grants DROP CONSTRAINT IF EXISTS billing_grants_source_check;
    ALTER TABLE billing_grants
      ADD CONSTRAINT billing_grants_source_check
      CHECK (source IN ('revenuecat', 'admin_comp', 'dev_fake', 'stripe'));
  END IF;
END
$$;
