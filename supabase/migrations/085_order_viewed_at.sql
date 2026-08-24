-- 085: track when an admin has seen a new (pending) order so the "New" badge can disappear
ALTER TABLE public.renewal_orders ADD COLUMN IF NOT EXISTS viewed_at TIMESTAMPTZ;
ALTER TABLE public.renewal_orders ADD COLUMN IF NOT EXISTS viewed_by UUID REFERENCES auth.users(id);

CREATE INDEX IF NOT EXISTS idx_renewal_orders_viewed_at ON public.renewal_orders(viewed_at) WHERE viewed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_renewal_orders_status_viewed ON public.renewal_orders(status, viewed_at);
