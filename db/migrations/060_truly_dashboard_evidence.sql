BEGIN;
SET LOCAL lock_timeout='5s';

ALTER TABLE app.truly_kernel_reports
  ADD COLUMN dashboard_text text,
  ADD CONSTRAINT truly_dashboard_text_scope CHECK (
    dashboard_text IS NULL OR (rest_day IS NOT NULL AND state IN ('observed','no_data')
      AND octet_length(dashboard_text) BETWEEN 1 AND 48000));

CREATE OR REPLACE FUNCTION app.claim_truly_rest()
RETURNS TABLE(ticket uuid,profile_id text,email text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  WITH due AS MATERIALIZED (
    SELECT a.id,a.kernel_binding,a.kernel_profile_id,a.email
    FROM app.gmail_accounts a
    LEFT JOIN LATERAL (
      SELECT max(r.observed_at) FILTER (WHERE r.state='observed'
        AND r.dashboard_text IS NOT NULL AND r.period='7d' AND r.metrics ?& ARRAY['sent','spam']) AS covered_at,
        max(r.requested_at) FILTER (WHERE r.rest_day IS NOT NULL OR r.state='pending') AS attempted_at
      FROM app.truly_kernel_reports r WHERE r.account_id=a.id AND r.binding=a.kernel_binding
    ) latest ON true
    WHERE a.delivery_mode='trulyinbox' AND a.truly_credential_id IS NULL
      AND a.role<>'test_inbox' AND a.deleted_at IS NULL AND a.kernel_profile_id IS NOT NULL
      AND a.kernel_until >= (now() AT TIME ZONE 'Europe/Paris')::date
      AND (latest.covered_at IS NULL OR latest.covered_at <= now()-interval '119 hours')
      AND (latest.attempted_at IS NULL OR latest.attempted_at<=now()-interval '20 hours')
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


CREATE FUNCTION app.finish_truly_rest_with_snapshot(p_ticket uuid,p_state text,p_metrics jsonb,p_text text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
BEGIN
  IF p_text IS NOT NULL AND (p_state NOT IN ('observed','no_data') OR octet_length(p_text) NOT BETWEEN 1 AND 48000)
    THEN RAISE EXCEPTION 'invalid_truly_dashboard_text'; END IF;
  IF NOT app.finish_truly_rest(p_ticket,p_state,p_metrics,NULL) THEN RETURN false; END IF;
  IF p_text IS NULL THEN RETURN true; END IF;
  UPDATE app.truly_kernel_reports SET dashboard_text=p_text
  WHERE id=p_ticket AND rest_day IS NOT NULL AND (dashboard_text IS NULL OR dashboard_text=p_text);
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION app.finish_truly_rest_with_snapshot(uuid,text,jsonb,text) FROM PUBLIC,prospection95_agent,prospection95_crm;
GRANT EXECUTE ON FUNCTION app.finish_truly_rest_with_snapshot(uuid,text,jsonb,text) TO prospection95_app;

CREATE OR REPLACE VIEW agent_api.truly_rest_coverage WITH (security_barrier=true) AS
 SELECT t.account_id,t.email,t.collection,last.state AS last_state,last.requested_at AS last_attempt_at,
        ok.observed_at,ok.metrics,NULL::boolean AS ready_for_outbound,
        evidence.dashboard_text,evidence.observed_at AS dashboard_observed_at
 FROM agent_api.truly_tracking t
 JOIN app.gmail_accounts a ON a.id=t.account_id
 LEFT JOIN LATERAL (
   SELECT r.state,r.requested_at FROM app.truly_kernel_reports r
   WHERE r.account_id=a.id AND r.binding=a.kernel_binding AND r.rest_day IS NOT NULL
   ORDER BY r.requested_at DESC,r.id DESC LIMIT 1
 ) last ON true
 LEFT JOIN LATERAL (
   SELECT r.observed_at,r.metrics,r.ready_for_outbound FROM app.truly_kernel_reports r
   WHERE r.account_id=a.id AND r.binding=a.kernel_binding AND r.rest_day IS NOT NULL AND r.state='observed'
   ORDER BY r.observed_at DESC,r.id DESC LIMIT 1
 ) ok ON true
 LEFT JOIN LATERAL (
   SELECT r.dashboard_text,r.observed_at FROM app.truly_kernel_reports r
   WHERE r.account_id=a.id AND r.binding=a.kernel_binding AND r.rest_day IS NOT NULL AND r.dashboard_text IS NOT NULL
   ORDER BY r.observed_at DESC,r.id DESC LIMIT 1
 ) evidence ON true;

INSERT INTO app.schema_migrations(version) VALUES('060_truly_dashboard_evidence') ON CONFLICT DO NOTHING;
COMMIT;
