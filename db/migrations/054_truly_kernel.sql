BEGIN;

-- No profile contents or live browser URLs. A new binding invalidates stale agent work.
ALTER TABLE app.gmail_accounts
  ADD COLUMN kernel_profile_id text UNIQUE CHECK (
    kernel_profile_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$'
    AND kernel_profile_id !~* '^(ti_(ws|pk)_|sk_|sk-|kernel_api_|krl_)'),
  ADD COLUMN kernel_until date,
  ADD COLUMN kernel_binding uuid,
  ADD CONSTRAINT kernel_scope CHECK (
    (kernel_profile_id IS NOT NULL) = (kernel_binding IS NOT NULL)
    AND (kernel_until IS NULL OR (kernel_profile_id IS NOT NULL AND delivery_mode='trulyinbox'
      AND truly_credential_id IS NULL AND deleted_at IS NULL AND role<>'test_inbox')));

-- A rolling dashboard snapshot must never be summed with daily API or owner counts.
CREATE TABLE app.truly_kernel_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES app.gmail_accounts(id),
  binding uuid NOT NULL,
  run_id uuid REFERENCES audit.agent_runs(id),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  observed_at timestamptz,
  state text NOT NULL CHECK(state IN ('pending','observed','expired','wrong_account','restricted','unavailable','no_data','plugin_missing')),
  period text CHECK(period IN ('7d','30d','all','unknown')),
  metrics jsonb NOT NULL DEFAULT '{}',
  UNIQUE (account_id,run_id),
  CHECK ((state='pending')=(observed_at IS NULL)),
  CHECK (CASE WHEN state='observed' THEN period IS NOT NULL AND metrics<>'{}' ELSE period IS NULL AND metrics='{}' END),
  CHECK (jsonb_typeof(metrics)='object' AND
    (metrics-ARRAY['sent','spam','delivered','bounced','spam_pct','inbox_pct','health','deliverability_pct'])='{}')
);
CREATE INDEX truly_kernel_last ON app.truly_kernel_reports(account_id,binding,requested_at DESC);

CREATE FUNCTION app.validate_truly_metrics() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE item record; n numeric;
BEGIN
  FOR item IN SELECT * FROM jsonb_each(NEW.metrics) LOOP
    IF jsonb_typeof(item.value)<>'number' THEN RAISE EXCEPTION 'invalid_metric_type'; END IF;
    n:=item.value::numeric;
    IF n<0 OR (CASE WHEN item.key IN ('sent','spam','delivered','bounced')
      THEN n>1000000 OR n<>trunc(n) OR (item.key<>'sent' AND n>(NEW.metrics->>'sent')::numeric)
      ELSE n>100 END) THEN RAISE EXCEPTION 'invalid_metric_range'; END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER validate_truly_metrics BEFORE INSERT OR UPDATE ON app.truly_kernel_reports
FOR EACH ROW EXECUTE FUNCTION app.validate_truly_metrics();

-- Reuse the daily agent read. Credentials, disabled modes and expired sessions are excluded.
CREATE VIEW agent_api.truly_kernel_due WITH (security_barrier=true) AS
 SELECT a.id AS account_id
 FROM app.gmail_accounts a
 LEFT JOIN LATERAL (
   SELECT r.state,r.requested_at FROM app.truly_kernel_reports r
   WHERE r.account_id=a.id AND r.binding=a.kernel_binding AND r.run_id IS NOT NULL
   ORDER BY r.requested_at DESC LIMIT 1
 ) last ON true
 WHERE a.delivery_mode='trulyinbox' AND a.truly_credential_id IS NULL
   AND a.kernel_profile_id IS NOT NULL AND a.kernel_until>=(now() AT TIME ZONE 'Europe/Paris')::date
   AND a.role<>'test_inbox' AND a.deleted_at IS NULL
   AND (last.state IS NULL OR (last.state NOT IN ('expired','wrong_account','restricted','plugin_missing')
     AND (last.requested_at AT TIME ZONE 'Europe/Paris')::date+7 <= (now() AT TIME ZONE 'Europe/Paris')::date));

CREATE FUNCTION agent_api.claim_truly_kernel(p_account uuid,p_run uuid)
RETURNS TABLE(ticket uuid,profile_id text,email text,authorized_until date)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,audit,agent_api AS $$
DECLARE a app.gmail_accounts; claim_id uuid;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM audit.agent_runs WHERE id=p_run AND agent_type='deliverability' AND status='running')
    THEN RAISE EXCEPTION 'deliverability_run_not_active'; END IF;
  SELECT * INTO a FROM app.gmail_accounts WHERE id=p_account FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM agent_api.truly_kernel_due d WHERE d.account_id=p_account) THEN RETURN; END IF;
  INSERT INTO app.truly_kernel_reports(account_id,binding,run_id,state)
    VALUES(p_account,a.kernel_binding,p_run,'pending') ON CONFLICT(account_id,run_id) DO NOTHING RETURNING id INTO claim_id;
  IF claim_id IS NOT NULL THEN
    RETURN QUERY SELECT claim_id,a.kernel_profile_id,a.email,a.kernel_until;
  END IF;
END;
$$;

CREATE FUNCTION agent_api.record_truly_kernel(p_ticket uuid,p_run uuid,p_state text,p_period text,p_metrics jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,audit AS $$
DECLARE a app.gmail_accounts; r app.truly_kernel_reports;
BEGIN
  IF p_state IS NULL OR p_state='pending' OR p_metrics IS NULL OR NOT EXISTS(
    SELECT 1 FROM audit.agent_runs WHERE id=p_run AND agent_type='deliverability' AND status='running')
    THEN RAISE EXCEPTION 'invalid_kernel_report'; END IF;
  SELECT g.* INTO a FROM app.gmail_accounts g JOIN app.truly_kernel_reports t ON t.account_id=g.id
    WHERE t.id=p_ticket AND t.run_id=p_run FOR UPDATE OF g;
  IF NOT FOUND OR a.delivery_mode<>'trulyinbox' OR a.deleted_at IS NOT NULL OR a.truly_credential_id IS NOT NULL
    OR a.kernel_until IS NULL OR a.kernel_until<(clock_timestamp() AT TIME ZONE 'Europe/Paris')::date THEN RETURN false; END IF;
  SELECT * INTO r FROM app.truly_kernel_reports WHERE id=p_ticket AND binding=a.kernel_binding AND run_id=p_run FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF r.state<>'pending' THEN
    RETURN r.state=p_state AND r.period IS NOT DISTINCT FROM p_period AND r.metrics=p_metrics;
  END IF;
  IF r.requested_at<clock_timestamp()-interval '2 hours' THEN RETURN false; END IF;
  UPDATE app.truly_kernel_reports SET state=p_state,period=p_period,metrics=p_metrics,observed_at=clock_timestamp()
    WHERE id=r.id;
  RETURN true;
END;
$$;

REVOKE ALL ON app.truly_kernel_reports FROM PUBLIC,prospection95_agent,prospection95_crm,prospection95_app;
GRANT SELECT,INSERT ON app.truly_kernel_reports TO prospection95_app;
REVOKE ALL ON agent_api.truly_kernel_due FROM PUBLIC,prospection95_crm;
GRANT SELECT ON agent_api.truly_kernel_due TO prospection95_agent;
REVOKE ALL ON FUNCTION app.validate_truly_metrics(),agent_api.claim_truly_kernel(uuid,uuid),
  agent_api.record_truly_kernel(uuid,uuid,text,text,jsonb) FROM PUBLIC,prospection95_agent,prospection95_crm;
GRANT EXECUTE ON FUNCTION agent_api.claim_truly_kernel(uuid,uuid),
  agent_api.record_truly_kernel(uuid,uuid,text,text,jsonb) TO prospection95_agent;

INSERT INTO app.schema_migrations(version) VALUES('054_truly_kernel');
COMMIT;
