BEGIN;
SET LOCAL lock_timeout='5s';

CREATE OR REPLACE FUNCTION app.claim_truly_rest()
RETURNS TABLE(ticket uuid,profile_id text,email text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  WITH due AS MATERIALIZED (
    SELECT a.id,a.kernel_binding,a.kernel_profile_id,a.email
    FROM app.gmail_accounts a
    LEFT JOIN LATERAL (
      SELECT max(r.observed_at) FILTER (WHERE r.dashboard_text LIKE '[TrulyInbox tabs v2]%' AND
        r.dashboard_text LIKE '%[Overview 7d visible]%') AS covered_at,
        max(r.requested_at) FILTER (WHERE r.rest_day IS NOT NULL OR r.state='pending') AS attempted_at
      FROM app.truly_kernel_reports r WHERE r.account_id=a.id AND r.binding=a.kernel_binding
    ) latest ON true
    WHERE a.delivery_mode='trulyinbox' AND a.truly_credential_id IS NULL
      AND a.role<>'test_inbox' AND a.deleted_at IS NULL AND a.kernel_profile_id IS NOT NULL
      AND a.kernel_until >= (now() AT TIME ZONE 'Europe/Paris')::date
      AND (latest.covered_at IS NULL OR latest.covered_at <= now()-interval '119 hours')
      AND (latest.attempted_at IS NULL OR latest.attempted_at<=now()-interval '12 hours')
    ORDER BY latest.covered_at NULLS FIRST,latest.attempted_at NULLS FIRST,a.id
    FOR UPDATE OF a SKIP LOCKED
  ), created AS (
    INSERT INTO app.truly_kernel_reports(account_id,binding,state,rest_day)
    SELECT id,kernel_binding,'pending',(now() AT TIME ZONE 'Europe/Paris')::date FROM due
    ON CONFLICT DO NOTHING
    RETURNING id,account_id
  )
  SELECT c.id,d.kernel_profile_id,d.email FROM created c JOIN due d ON d.id=c.account_id
$$;


INSERT INTO app.schema_migrations(version) VALUES('061_truly_tab_retry') ON CONFLICT DO NOTHING;
COMMIT;
