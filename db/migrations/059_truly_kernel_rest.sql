BEGIN;
SET LOCAL lock_timeout='5s';

ALTER TABLE app.truly_kernel_reports
  ADD COLUMN rest_day date,
  ADD COLUMN ready_for_outbound boolean,
  ADD CONSTRAINT truly_rest_scope CHECK (rest_day IS NULL OR run_id IS NULL),
  ADD CONSTRAINT truly_ready_scope CHECK (ready_for_outbound IS NULL OR (rest_day IS NOT NULL AND state='observed'));

CREATE UNIQUE INDEX truly_rest_one_per_day ON app.truly_kernel_reports(account_id,binding,rest_day)
  WHERE rest_day IS NOT NULL;

CREATE FUNCTION app.claim_truly_rest()
RETURNS TABLE(ticket uuid,profile_id text,email text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  WITH due AS MATERIALIZED (
    SELECT a.id,a.kernel_binding,a.kernel_profile_id,a.email
    FROM app.gmail_accounts a
    LEFT JOIN LATERAL (
      SELECT max(r.observed_at) FILTER (WHERE r.state='observed'
        AND r.period='7d' AND r.metrics ?& ARRAY['sent','spam']) AS covered_at,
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

CREATE FUNCTION app.finish_truly_rest(p_ticket uuid,p_state text,p_metrics jsonb,p_ready boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE a app.gmail_accounts; r app.truly_kernel_reports;
BEGIN
  IF p_state IS NULL OR p_state NOT IN ('observed','unavailable','no_data','expired','restricted')
    OR p_metrics IS NULL OR (p_state='observed' AND NOT (p_metrics ?& ARRAY['sent','spam']))
    OR (p_state<>'observed' AND (p_metrics<>'{}'::jsonb OR p_ready IS NOT NULL))
    THEN RAISE EXCEPTION 'invalid_truly_rest_result'; END IF;
  SELECT g.* INTO a FROM app.gmail_accounts g JOIN app.truly_kernel_reports t ON t.account_id=g.id
    WHERE t.id=p_ticket AND t.rest_day IS NOT NULL FOR UPDATE OF g;
  IF NOT FOUND OR a.delivery_mode<>'trulyinbox' OR a.deleted_at IS NOT NULL OR a.role='test_inbox'
    OR a.truly_credential_id IS NOT NULL OR a.kernel_until IS NULL
    OR a.kernel_until<(now() AT TIME ZONE 'Europe/Paris')::date THEN RETURN false; END IF;
  SELECT * INTO r FROM app.truly_kernel_reports WHERE id=p_ticket AND binding=a.kernel_binding AND rest_day IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF r.state<>'pending' THEN
    RETURN r.state=p_state AND r.metrics=p_metrics AND r.ready_for_outbound IS NOT DISTINCT FROM p_ready;
  END IF;
  IF r.requested_at<now()-interval '2 hours' THEN RETURN false; END IF;
  UPDATE app.truly_kernel_reports SET state=p_state,period=CASE WHEN p_state='observed' THEN '7d' END,
    metrics=p_metrics,ready_for_outbound=p_ready,observed_at=clock_timestamp() WHERE id=r.id;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION app.claim_truly_rest(),app.finish_truly_rest(uuid,text,jsonb,boolean)
  FROM PUBLIC,prospection95_agent,prospection95_crm;
GRANT EXECUTE ON FUNCTION app.claim_truly_rest(),app.finish_truly_rest(uuid,text,jsonb,boolean) TO prospection95_app;

CREATE VIEW agent_api.truly_rest_coverage WITH (security_barrier=true) AS
 SELECT t.account_id,t.email,t.collection,last.state AS last_state,last.requested_at AS last_attempt_at,
        ok.observed_at,ok.metrics,ok.ready_for_outbound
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
 ) ok ON true;
REVOKE ALL ON agent_api.truly_rest_coverage FROM PUBLIC,prospection95_crm;
GRANT SELECT ON agent_api.truly_rest_coverage TO prospection95_agent;

CREATE OR REPLACE VIEW agent_api.truly_observations WITH (security_barrier=true) AS
 SELECT r.account_id,r.observed_at,
        CASE WHEN r.rest_day IS NOT NULL THEN 'kernel_rest' WHEN r.run_id IS NULL THEN 'manual' ELSE 'kernel' END AS source,
        r.period,NULL::date AS day,r.metrics
 FROM app.truly_kernel_reports r JOIN agent_api.truly_tracking t USING(account_id)
 WHERE r.state='observed'
 UNION ALL
 SELECT d.account_id,d.observed_at,d.source,'day',d.day,
   jsonb_strip_nulls(jsonb_build_object('sent',d.sent,'spam',d.spam,'delivered',d.delivered,'bounced',d.bounced))
 FROM app.truly_daily d JOIN agent_api.truly_tracking t USING(account_id)
 WHERE d.day<(now() AT TIME ZONE 'UTC')::date AND (d.source='api' OR NOT EXISTS (
   SELECT FROM app.truly_daily other WHERE other.account_id=d.account_id AND other.day=d.day AND other.source='api'));

INSERT INTO app.schema_migrations(version) VALUES('059_truly_kernel_rest') ON CONFLICT DO NOTHING;
COMMIT;
