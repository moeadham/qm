SET LOCAL lock_timeout = '5s';

WITH changed AS (
  UPDATE public.individual_model_auth_flag
     SET json = CASE
       WHEN id LIKE 'org:%' THEN (json - 'on' - 'provider') || jsonb_build_object(
         'mode',
         COALESCE(json ->> 'mode', CASE WHEN json -> 'on' = 'true'::jsonb THEN 'required' ELSE 'optional' END)
       )
       ELSE json - 'provider'
     END
   WHERE (id LIKE 'org:%' AND (json ? 'on' OR json ? 'provider')) OR (id NOT LIKE 'org:%' AND json ? 'provider')
  RETURNING tenant_id
)
UPDATE public.durable_map_versions SET v = v + 1
 WHERE tbl = 'individual_model_auth_flag' AND tenant_id IN (SELECT tenant_id FROM changed);
