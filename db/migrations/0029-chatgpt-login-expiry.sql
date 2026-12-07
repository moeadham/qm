SET LOCAL lock_timeout = '5s';

WITH changed AS (
  UPDATE public.keychain_credentials
     SET json = json || jsonb_build_object('expiresAt', (extract(epoch FROM clock_timestamp()) * 1000)::bigint)
   WHERE json ->> 'host' = 'auth.openai.com'
     AND json -> 'refresh' ->> 'accountType' = 'individual-model'
     AND NOT json ? 'expiresAt'
  RETURNING tenant_id
)
UPDATE public.durable_map_versions SET v = v + 1
 WHERE tbl = 'keychain_credentials' AND tenant_id IN (SELECT tenant_id FROM changed);
