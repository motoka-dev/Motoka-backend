-- =============================================
-- ADD MONIPAY PAYMENT GATEWAY SUPPORT
-- Migration 086: Retire Monicredit, add Monipay as its replacement
-- =============================================
-- Postgres doesn't support removing enum values, so the old 'monicredit'
-- value stays in the payment_gateway enum but is no longer routed to by the
-- application (see gateway.factory.js) — same pattern this project already
-- used for the 'moniecredit' -> 'monicredit' rename (see migration 026a).
-- Existing 'monicredit' rows are left as-is for audit/reporting history,
-- not rewritten to 'monipay'.

-- STEP 1: Add 'monipay' to the payment_gateway enum, if it doesn't exist
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumlabel = 'monipay'
    AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'payment_gateway')
  ) THEN
    ALTER TYPE payment_gateway ADD VALUE 'monipay';
  END IF;
END $$;

-- STEP 2: Add Monipay's own reference columns to payment_transactions.
-- Monipay's request/response shape mirrors Paystack's (reference + access_code),
-- so this is a simpler two-column pair rather than Monicredit's five
-- VA-specific columns (order_id, transaction_id, account_number, bank_name,
-- account_name) — those stay on the table, still populated on historical
-- Monicredit rows, just unused going forward.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
    AND table_name = 'payment_transactions'
    AND column_name = 'monipay_reference'
  ) THEN
    ALTER TABLE public.payment_transactions
      ADD COLUMN monipay_reference VARCHAR(100);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
    AND table_name = 'payment_transactions'
    AND column_name = 'monipay_access_code'
  ) THEN
    ALTER TABLE public.payment_transactions
      ADD COLUMN monipay_access_code VARCHAR(100);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_payment_transactions_monipay_reference
  ON public.payment_transactions(monipay_reference);
