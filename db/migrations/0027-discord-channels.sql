SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.discord_channels (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT discord_channels_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT discord_channels_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

DO $discord_channels$
DECLARE
  existing uuid;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'discord_channels' AND column_name = 'tenant_id'
  ) THEN
    IF EXISTS (SELECT 1 FROM public.discord_channels) THEN
      IF NOT EXISTS (SELECT 1 FROM public.tenants) THEN
        INSERT INTO public.tenants DEFAULT VALUES;
      END IF;
      SELECT id INTO existing FROM public.tenants ORDER BY created_at, id LIMIT 1;
    END IF;
    EXECUTE format('ALTER TABLE public.discord_channels ADD COLUMN tenant_id uuid NOT NULL DEFAULT %L', existing);
    ALTER TABLE public.discord_channels ALTER COLUMN tenant_id SET DEFAULT public.qm_bound_tenant();
    ALTER TABLE public.discord_channels DROP CONSTRAINT discord_channels_pkey;
    ALTER TABLE public.discord_channels ADD CONSTRAINT discord_channels_pkey PRIMARY KEY (tenant_id, id);
    ALTER TABLE public.discord_channels
      ADD CONSTRAINT discord_channels_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);
  END IF;
END $discord_channels$;

ALTER TABLE public.discord_channels ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.discord_channels;
CREATE POLICY tenant_isolation ON public.discord_channels USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_discord_channels() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM discord_channels WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_discord_channels_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'discord_channels'::text FROM discord_channels WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;
