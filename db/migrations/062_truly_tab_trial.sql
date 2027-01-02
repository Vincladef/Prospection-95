BEGIN;
SET LOCAL lock_timeout='5s';

CREATE TABLE app.truly_tab_trials (
  ticket uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES app.gmail_accounts(id),
  binding uuid NOT NULL,
  trial_slot timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','observed','unavailable','no_data','expired','restricted')),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  observed_at timestamptz,
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metrics)='object'),
  dashboard_text text CHECK (dashboard_text IS NULL OR octet_length(dashboard_text) BETWEEN 1 AND 48000),
  UNIQUE (trial_slot, account_id, binding)
);
REVOKE ALL ON app.truly_tab_trials FROM PUBLIC,prospection95_agent,prospection95_crm,prospection95_app;

CREATE FUNCTION app.claim_truly_tab_trial()
RETURNS TABLE(ticket uuid,profile_id text,email text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  WITH eligible AS MATERIALIZED (
    SELECT a.id,a.kernel_binding,a.kernel_profile_id,a.email
    FROM app.gmail_accounts a
    WHERE a.delivery_mode='trulyinbox' AND a.truly_credential_id IS NULL
      AND a.role<>'test_inbox' AND a.deleted_at IS NULL AND a.kernel_profile_id IS NOT NULL
      AND a.kernel_binding IS NOT NULL AND a.kernel_until >= (now() AT TIME ZONE 'Europe/Paris')::date
      AND now() >= timestamptz '2027-01-02 16:00:00+00'
      AND now() < timestamptz '2027-01-02 16:12:00+00'
    ORDER BY a.id
    FOR UPDATE OF a SKIP LOCKED
  ), created AS (
    INSERT INTO app.truly_tab_trials(account_id,binding,trial_slot)
    SELECT id,kernel_binding,timestamptz '2027-01-02 16:00:00+00' FROM eligible
    ON CONFLICT DO NOTHING
    RETURNING app.truly_tab_trials.ticket,account_id
  )
  SELECT c.ticket,d.kernel_profile_id,d.email FROM created c JOIN eligible d ON d.id=c.account_id
$$;

CREATE FUNCTION app.finish_truly_tab_trial(p_ticket uuid,p_state text,p_metrics jsonb,p_text text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
BEGIN
  IF p_state IS NULL OR p_state NOT IN ('observed','unavailable','no_data','expired','restricted')
    OR p_metrics IS NULL OR jsonb_typeof(p_metrics)<>'object'
    OR (p_metrics - ARRAY['sent','spam','spam_pct']) <> '{}'::jsonb
    OR (p_text IS NOT NULL AND (p_state NOT IN ('observed','no_data') OR octet_length(p_text) NOT BETWEEN 1 AND 48000))
    THEN RAISE EXCEPTION 'invalid_truly_trial_result'; END IF;
  UPDATE app.truly_tab_trials t SET state=p_state,observed_at=clock_timestamp(),metrics=p_metrics,dashboard_text=p_text
  FROM app.gmail_accounts a
  WHERE t.ticket=p_ticket AND t.state='pending' AND t.requested_at>now()-interval '30 minutes'
    AND a.id=t.account_id AND a.kernel_binding=t.binding AND a.delivery_mode='trulyinbox'
    AND a.deleted_at IS NULL AND a.truly_credential_id IS NULL AND a.role<>'test_inbox'
    AND a.kernel_until >= (now() AT TIME ZONE 'Europe/Paris')::date;
  IF FOUND THEN RETURN true; END IF;
  RETURN EXISTS(SELECT 1 FROM app.truly_tab_trials t WHERE t.ticket=p_ticket AND t.state=p_state
    AND t.metrics=p_metrics AND t.dashboard_text IS NOT DISTINCT FROM p_text);
END;
$$;
REVOKE ALL ON FUNCTION app.claim_truly_tab_trial(),app.finish_truly_tab_trial(uuid,text,jsonb,text)
  FROM PUBLIC,prospection95_agent,prospection95_crm;
GRANT EXECUTE ON FUNCTION app.claim_truly_tab_trial(),app.finish_truly_tab_trial(uuid,text,jsonb,text) TO prospection95_app;

CREATE VIEW agent_api.truly_tab_trial_results WITH (security_barrier=true) AS
 SELECT a.email,t.trial_slot,t.state,t.requested_at,t.observed_at,t.metrics,t.dashboard_text
 FROM app.truly_tab_trials t JOIN app.gmail_accounts a ON a.id=t.account_id AND a.kernel_binding=t.binding
 WHERE a.deleted_at IS NULL AND a.delivery_mode='trulyinbox' AND a.truly_credential_id IS NULL;
REVOKE ALL ON agent_api.truly_tab_trial_results FROM PUBLIC,prospection95_crm;
GRANT SELECT ON agent_api.truly_tab_trial_results TO prospection95_agent;

INSERT INTO app.schema_migrations(version) VALUES('062_truly_tab_trial') ON CONFLICT DO NOTHING;
COMMIT;
