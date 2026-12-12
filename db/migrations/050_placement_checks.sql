BEGIN;

CREATE TABLE app.placement_services (
  code text PRIMARY KEY,
  name text NOT NULL,
  priority integer NOT NULL,
  publishes_results boolean NOT NULL,
  daily_test_budget integer NOT NULL CHECK(daily_test_budget > 0),
  automatic_enabled boolean NOT NULL DEFAULT false,
  create_blocked_until timestamptz,
  read_blocked_until timestamptz,
  last_error_code text,
  last_available_count integer,
  last_available_at timestamptz
);
INSERT INTO app.placement_services(code,name,priority,publishes_results,daily_test_budget) VALUES
 ('email_spam_tester','Email Spam Tester',10,true,20),
 ('inbox_check','Inbox Check',20,false,4);

CREATE TABLE app.placement_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES app.gmail_accounts(id),
  service text NOT NULL REFERENCES app.placement_services(code),
  agent_run_id uuid REFERENCES audit.agent_runs(id),
  requested_by text,
  public_results_accepted boolean NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'queued' CHECK(status IN
    ('queued','allocating','sending','observing','complete','failed','creation_unknown')),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_action_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  lease_token uuid,
  lease_expires_at timestamptz,
  report_token text,
  send_deadline timestamptz,
  expires_at timestamptz,
  smtp_state text CHECK(smtp_state IN ('accepted','failed','uncertain','blocked')),
  smtp_at timestamptz,
  report_status text,
  observed_at timestamptz,
  poll_attempts integer NOT NULL DEFAULT 0,
  error_code text
);
CREATE UNIQUE INDEX placement_checks_active_account_idx ON app.placement_checks(account_id)
  WHERE status IN ('queued','allocating','sending','observing');
CREATE INDEX placement_checks_due_idx ON app.placement_checks(next_action_at,id)
  WHERE status IN ('queued','observing');
CREATE INDEX placement_checks_recent_idx ON app.placement_checks(account_id,started_at DESC);
CREATE INDEX placement_checks_service_quota_idx ON app.placement_checks(service,started_at);

CREATE TABLE app.placement_seeds (
  check_id uuid NOT NULL REFERENCES app.placement_checks(id),
  seed_key text NOT NULL,
  mailbox_provider text NOT NULL,
  mailbox_type text,
  smtp_state text CHECK(smtp_state IN ('accepted','rejected','uncertain')),
  outcome text NOT NULL DEFAULT 'pending' CHECK(outcome IN
    ('inbox','spam','other','not_received','pending','unknown','not_sent')),
  category text,
  observed_at timestamptz,
  PRIMARY KEY(check_id,seed_key)
);

CREATE FUNCTION app.request_placement_check(
  p_account uuid, p_service text, p_due timestamptz, p_key text, p_run uuid,
  p_actor text, p_public_accepted boolean
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,audit AS $$
DECLARE account app.gmail_accounts; service app.placement_services; existing app.placement_checks;
BEGIN
  IF length(coalesce(p_key,'')) NOT BETWEEN 8 AND 200
     OR p_due>clock_timestamp()+interval '7 days'
     OR (p_run IS NULL)=(p_actor IS NULL) THEN
    RAISE EXCEPTION 'invalid_placement_request' USING ERRCODE='22023';
  END IF;
  SELECT * INTO account FROM app.gmail_accounts WHERE id=p_account FOR UPDATE;
  SELECT * INTO existing FROM app.placement_checks WHERE idempotency_key=p_key;
  IF FOUND THEN
    IF existing.account_id IS DISTINCT FROM p_account OR
      (p_service IS NOT NULL AND existing.service IS DISTINCT FROM p_service) OR
      (existing.agent_run_id IS NULL) <> (p_run IS NULL) THEN RAISE EXCEPTION 'placement_idempotency_conflict'; END IF;
    RETURN existing.id;
  END IF;
  IF p_run IS NOT NULL AND NOT EXISTS(SELECT 1 FROM audit.agent_runs
    WHERE id=p_run AND agent_type='deliverability' AND status='running') THEN
    RAISE EXCEPTION 'deliverability_run_not_active';
  END IF;
  IF account.id IS NULL OR account.status<>'active' OR account.deleted_at IS NOT NULL
    OR account.paused_at IS NOT NULL OR account.credential_id IS NULL OR account.role='test_inbox' THEN
    RAISE EXCEPTION 'placement_sender_not_available';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM app.settings WHERE singleton AND outbound_enabled AND NOT emergency_stop) THEN
    RAISE EXCEPTION 'placement_sending_disabled';
  END IF;
  SELECT * INTO service FROM app.placement_services s
    WHERE (p_service IS NULL OR s.code=p_service) AND (p_run IS NULL OR s.automatic_enabled)
    ORDER BY priority LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'placement_service_not_available'; END IF;
  IF service.publishes_results AND p_run IS NULL AND p_public_accepted IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'placement_public_consent_required';
  END IF;
  IF EXISTS(SELECT 1 FROM app.placement_checks WHERE account_id=p_account AND
    (status IN ('queued','allocating','sending','observing') OR started_at>clock_timestamp()-interval '24 hours')) THEN
    RAISE EXCEPTION 'placement_cooldown';
  END IF;
  INSERT INTO app.placement_checks(account_id,service,agent_run_id,requested_by,public_results_accepted,idempotency_key,next_action_at)
  VALUES(p_account,service.code,p_run,p_actor,service.publishes_results,p_key,greatest(clock_timestamp(),p_due))
  RETURNING * INTO existing;
  RETURN existing.id;
END;
$$;

CREATE FUNCTION agent_api.request_placement_check(p_account uuid,p_service text,p_due timestamptz,p_key text,p_run uuid)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT app.request_placement_check(p_account,p_service,p_due,p_key,p_run,NULL,false);
$$;

CREATE FUNCTION app.placement_sender_ready(p_account uuid,p_manual boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT EXISTS(SELECT 1 FROM app.gmail_accounts a JOIN app.settings s ON s.singleton
  WHERE a.id=p_account AND a.status='active' AND a.paused_at IS NULL AND a.deleted_at IS NULL
    AND a.role<>'test_inbox' AND a.credential_id IS NOT NULL AND s.outbound_enabled AND NOT s.emergency_stop
    AND (p_manual OR (extract(isodow FROM clock_timestamp() AT TIME ZONE a.timezone)::smallint=ANY(a.send_days)
    AND (clock_timestamp() AT TIME ZONE a.timezone)::time>=a.send_start
    AND (clock_timestamp() AT TIME ZONE a.timezone)::time<a.send_end)));
$$;

CREATE FUNCTION app.claim_placement_check(p_services text[],p_allow_send boolean)
RETURNS TABLE(id uuid,service text,status text,email text,credential_id uuid,lease_token uuid,report_token text,
  expires_at timestamptz,send_deadline timestamptz,smtp_at timestamptz,poll_attempts integer,public_results_accepted boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE chosen app.placement_checks; service_row app.placement_services; today timestamptz;
BEGIN
  today:=date_trunc('day',clock_timestamp(),'UTC');
  UPDATE app.placement_checks c SET status='creation_unknown',error_code='placement_allocation_interrupted',
    lease_token=NULL,lease_expires_at=NULL
  WHERE c.status='allocating' AND c.lease_expires_at<clock_timestamp();
  UPDATE app.placement_checks c SET status='observing',smtp_state='uncertain',smtp_at=clock_timestamp(),
    error_code='placement_smtp_interrupted',next_action_at=clock_timestamp(),lease_token=NULL,lease_expires_at=NULL
  WHERE c.status='sending' AND c.lease_expires_at<clock_timestamp();

  SELECT c.* INTO chosen FROM app.placement_checks c JOIN app.placement_services s ON s.code=c.service
  WHERE c.status='observing' AND c.service=ANY(p_services) AND c.next_action_at<=clock_timestamp()
    AND (c.lease_expires_at IS NULL OR c.lease_expires_at<clock_timestamp())
    AND (s.read_blocked_until IS NULL OR s.read_blocked_until<=clock_timestamp() OR c.expires_at<=clock_timestamp())
  ORDER BY c.next_action_at,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED;

  IF NOT FOUND THEN
    IF NOT p_allow_send THEN RETURN; END IF;
    SELECT c.* INTO chosen FROM app.placement_checks c JOIN app.placement_services s ON s.code=c.service
    WHERE c.status='queued' AND c.service=ANY(p_services) AND c.next_action_at<=clock_timestamp()
      AND (c.agent_run_id IS NULL OR s.automatic_enabled)
      AND (s.create_blocked_until IS NULL OR s.create_blocked_until<=clock_timestamp())
      AND app.placement_sender_ready(c.account_id,c.agent_run_id IS NULL)
    ORDER BY c.next_action_at,s.priority,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT * INTO service_row FROM app.placement_services s WHERE s.code=chosen.service FOR UPDATE;
    IF service_row.create_blocked_until>clock_timestamp() THEN RETURN; END IF;
    IF (SELECT count(*) FROM app.placement_checks c
      WHERE c.service=chosen.service AND c.started_at>=today AND c.status<>'queued')>=service_row.daily_test_budget THEN
      UPDATE app.placement_services s SET create_blocked_until=today+interval '1 day' WHERE s.code=chosen.service;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY UPDATE app.placement_checks c SET
    status=CASE WHEN c.status='queued' THEN 'allocating' ELSE c.status END,
    started_at=CASE WHEN c.status='queued' THEN clock_timestamp() ELSE c.started_at END,
    lease_token=gen_random_uuid(),lease_expires_at=clock_timestamp()+interval '5 minutes'
  FROM app.gmail_accounts a WHERE c.id=chosen.id AND a.id=c.account_id
  RETURNING c.id,c.service,c.status,a.email,a.credential_id,c.lease_token,c.report_token,
    c.expires_at,c.send_deadline,c.smtp_at,c.poll_attempts,c.public_results_accepted;
END;
$$;

CREATE FUNCTION app.prepare_placement_send(p_check uuid,p_lease uuid,p_token text,p_deadline timestamptz,
 p_expires timestamptz,p_seeds jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE c app.placement_checks;
BEGIN
  SELECT * INTO c FROM app.placement_checks WHERE id=p_check AND status='allocating' AND lease_token=p_lease
    AND lease_expires_at>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_token IS NULL OR length(p_token) NOT BETWEEN 1 AND 128 OR p_deadline<=clock_timestamp()
     OR p_deadline>p_expires OR jsonb_array_length(p_seeds) NOT BETWEEN 2 AND 40 THEN
    RAISE EXCEPTION 'placement_invalid_reservation';
  END IF;
  INSERT INTO app.placement_seeds(check_id,seed_key,mailbox_provider,mailbox_type)
    SELECT c.id,seed_key,provider,mailbox_type FROM jsonb_to_recordset(p_seeds) AS x(seed_key text,provider text,mailbox_type text);
  UPDATE app.placement_checks SET status='sending',report_token=p_token,send_deadline=p_deadline,expires_at=p_expires
    WHERE id=c.id;
  RETURN true;
END;
$$;

CREATE FUNCTION app.placement_send_ready(p_check uuid,p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT EXISTS(SELECT 1 FROM app.placement_checks c JOIN app.placement_services s ON s.code=c.service
    WHERE c.id=p_check AND c.status='sending' AND c.lease_token=p_lease AND c.lease_expires_at>clock_timestamp()
      AND c.send_deadline>clock_timestamp() AND (c.agent_run_id IS NULL OR s.automatic_enabled)
      AND (NOT s.publishes_results OR c.public_results_accepted) AND app.placement_sender_ready(c.account_id,c.agent_run_id IS NULL));
$$;

CREATE FUNCTION app.finish_placement_smtp(p_check uuid,p_lease uuid,p_state text,p_error text,
  p_accepted text[],p_rejected text[]) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE c app.placement_checks;
BEGIN
  SELECT * INTO c FROM app.placement_checks WHERE id=p_check AND status='sending' AND lease_token=p_lease FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE app.placement_seeds SET smtp_state=CASE WHEN seed_key=ANY(p_accepted) THEN 'accepted'
    WHEN p_state IN ('failed','blocked') OR seed_key=ANY(p_rejected) THEN 'rejected' ELSE 'uncertain' END,
    outcome=CASE WHEN NOT seed_key=ANY(p_accepted) AND
      (p_state IN ('failed','blocked') OR seed_key=ANY(p_rejected)) THEN 'not_sent' ELSE outcome END
  WHERE check_id=c.id;
  UPDATE app.placement_checks SET status=CASE WHEN p_state IN ('accepted','uncertain') THEN 'observing' ELSE 'failed' END,
    smtp_state=p_state,smtp_at=clock_timestamp(),next_action_at=clock_timestamp()+interval '5 minutes',
    error_code=p_error,lease_token=NULL,lease_expires_at=NULL WHERE id=c.id;
  RETURN true;
END;
$$;

CREATE FUNCTION app.save_placement_report(p_check uuid,p_lease uuid,p_report_status text,p_terminal boolean,
 p_next timestamptz,p_rows jsonb,p_error text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE c app.placement_checks;
BEGIN
  SELECT * INTO c FROM app.placement_checks WHERE id=p_check AND status='observing' AND lease_token=p_lease FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  WITH received AS (
    SELECT DISTINCT ON (seed_key) seed_key,outcome,category,observed_at
    FROM jsonb_to_recordset(p_rows) AS x(seed_key text,outcome text,category text,observed_at timestamptz)
    ORDER BY seed_key,observed_at DESC NULLS LAST
  ), normalized AS (
    SELECT s.seed_key,
      CASE WHEN s.smtp_state='rejected' THEN 'not_sent'
        WHEN r.outcome IN ('inbox','spam','other') THEN r.outcome
        WHEN s.outcome IN ('inbox','spam','other','not_received') THEN s.outcome
        WHEN p_terminal AND r.outcome='not_received' AND s.smtp_state='accepted' AND p_error IS NULL THEN 'not_received'
        WHEN p_terminal THEN 'unknown' ELSE s.outcome END AS outcome,
      coalesce(r.category,s.category) AS category,
      CASE WHEN r.outcome IN ('inbox','spam','other','not_received') THEN coalesce(r.observed_at,clock_timestamp())
        ELSE s.observed_at END AS observed_at
    FROM app.placement_seeds s LEFT JOIN received r USING(seed_key) WHERE s.check_id=c.id
  )
  UPDATE app.placement_seeds s SET outcome=n.outcome,category=n.category,observed_at=n.observed_at
    FROM normalized n WHERE s.check_id=c.id AND s.seed_key=n.seed_key;

  UPDATE app.placement_checks SET status=CASE
    WHEN NOT p_terminal THEN 'observing'
    WHEN coalesce(p_report_status,c.report_status) IS NULL THEN 'failed'
    ELSE 'complete' END,
    report_status=coalesce(p_report_status,report_status),
    observed_at=CASE WHEN p_report_status IS NULL THEN observed_at ELSE clock_timestamp() END,
    next_action_at=p_next,poll_attempts=poll_attempts+1,error_code=p_error,
    lease_token=NULL,lease_expires_at=NULL WHERE id=c.id;
  RETURN true;
END;
$$;

CREATE VIEW agent_api.placement_services WITH (security_barrier=true) AS
 SELECT code,name,priority,publishes_results,daily_test_budget,automatic_enabled,create_blocked_until,
  read_blocked_until,last_error_code,last_available_count,last_available_at
 FROM app.placement_services;
CREATE VIEW agent_api.placement_checks WITH (security_barrier=true) AS
 SELECT c.id,c.account_id,c.service,c.status,c.requested_at,c.started_at,c.next_action_at,c.smtp_state,
  c.report_status,c.observed_at,c.error_code
 FROM app.placement_checks c;
CREATE VIEW agent_api.placement_observations WITH (security_barrier=true) AS
 SELECT c.id AS check_id,c.account_id,c.service,c.started_at,s.mailbox_provider,s.mailbox_type,s.outcome,
  s.category,s.observed_at,s.smtp_state
 FROM app.placement_checks c JOIN app.placement_seeds s ON s.check_id=c.id;

CREATE FUNCTION agent_api.placement_summary(p_since timestamptz,p_before timestamptz)
RETURNS TABLE(account_id uuid,service text,mailbox_provider text,checks bigint,measured_checks bigint,
  inbox bigint,spam bigint,other bigint,not_received bigint,pending bigint,unknown bigint,not_sent bigint,
  spam_rate double precision,lower_bound double precision,upper_bound double precision)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  WITH per_test AS (
    SELECT c.account_id,c.service,s.mailbox_provider,count(*) FILTER(WHERE s.outcome='inbox') AS inbox,
      count(*) FILTER(WHERE s.outcome='spam') AS spam,count(*) FILTER(WHERE s.outcome='other') AS other,
      count(*) FILTER(WHERE s.outcome='not_received') AS not_received,count(*) FILTER(WHERE s.outcome='pending') AS pending,
      count(*) FILTER(WHERE s.outcome='unknown') AS unknown,count(*) FILTER(WHERE s.outcome='not_sent') AS not_sent
    FROM app.placement_checks c JOIN app.placement_seeds s ON s.check_id=c.id
    WHERE c.started_at>=p_since AND c.started_at<p_before
    GROUP BY GROUPING SETS ((c.id,c.account_id,c.service,s.mailbox_provider),(c.id,c.account_id,c.service))
  ), summary AS (
    SELECT t.account_id,t.service,t.mailbox_provider,count(*) AS checks,count(*) FILTER(WHERE t.inbox+t.spam+t.other>0) AS measured,
      sum(t.inbox)::bigint AS inbox,sum(t.spam)::bigint AS spam,sum(t.other)::bigint AS other,
      sum(t.not_received)::bigint AS not_received,sum(t.pending)::bigint AS pending,sum(t.unknown)::bigint AS unknown,
      sum(t.not_sent)::bigint AS not_sent,avg(t.spam::double precision/nullif(t.inbox+t.spam+t.other,0)) AS rate
    FROM per_test t GROUP BY t.account_id,t.service,t.mailbox_provider
  )
  SELECT a.account_id,a.service,a.mailbox_provider,a.checks,a.measured,a.inbox,a.spam,a.other,a.not_received,a.pending,a.unknown,
    a.not_sent,a.rate,
    CASE WHEN a.measured>0 THEN greatest(0,a.rate-sqrt(ln(40::double precision)/(2*a.measured))) END,
    CASE WHEN a.measured>0 THEN least(1,a.rate+sqrt(ln(40::double precision)/(2*a.measured))) END
  FROM summary a;
$$;

DO $contract$
DECLARE prior text; updated text;
BEGIN
  prior:=pg_get_viewdef('agent_api.deliverability_evidence'::regclass);
  EXECUTE 'CREATE OR REPLACE VIEW agent_api.deliverability_evidence WITH (security_barrier=true) AS ' ||
    rtrim(prior,E';\n ') || $evidence$
    UNION ALL SELECT 'placement',c.id,c.account_id,c.observed_at,
      jsonb_build_object('service',c.service,'status',c.status,'outcomes',(SELECT jsonb_agg(
        jsonb_build_object('provider',s.mailbox_provider,'outcome',s.outcome,'count',s.count))
        FROM (SELECT mailbox_provider,outcome,count(*) FROM app.placement_seeds
          WHERE check_id=c.id GROUP BY mailbox_provider,outcome) s))
    FROM app.placement_checks c WHERE c.observed_at IS NOT NULL AND EXISTS(
      SELECT 1 FROM app.placement_seeds s WHERE s.check_id=c.id AND s.outcome IN ('inbox','spam','other'))
    $evidence$;
  prior:=pg_get_functiondef('agent_api.decide_account_volume(uuid,uuid,text,integer,numeric,text,jsonb,uuid,text)'::regprocedure);
  updated:=replace(prior,'latest_b uuid; latest_d uuid;','latest_b uuid; latest_d uuid; has_placement boolean;');
  updated:=replace(updated,' IF latest_b IS NOT NULL', $evidence$
 SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(p_evidence) AS item(value) WHERE item.value->>'kind'='placement') INTO has_placement;
 IF NOT has_placement AND latest_b IS NOT NULL$evidence$);
  updated:=replace(updated,' IF latest_d IS NOT NULL',' IF NOT has_placement AND latest_d IS NOT NULL');
  IF updated=prior OR position('AND latest_d IS NOT NULL' in updated)=0 THEN
    RAISE EXCEPTION 'placement_decision_patch_missing';
  END IF;
  EXECUTE updated;
END;
$contract$;

REVOKE ALL ON app.placement_services,app.placement_checks,app.placement_seeds
  FROM PUBLIC,prospection95_agent,prospection95_crm;
GRANT SELECT,UPDATE ON app.placement_services,app.placement_checks TO prospection95_app;
GRANT SELECT ON agent_api.placement_services,agent_api.placement_checks,agent_api.placement_observations
  TO prospection95_app,prospection95_agent;

REVOKE ALL ON FUNCTION app.request_placement_check(uuid,text,timestamptz,text,uuid,text,boolean),
  app.placement_sender_ready(uuid,boolean),app.claim_placement_check(text[],boolean),app.prepare_placement_send(uuid,uuid,text,timestamptz,timestamptz,jsonb),
  app.placement_send_ready(uuid,uuid),app.finish_placement_smtp(uuid,uuid,text,text,text[],text[]),
  app.save_placement_report(uuid,uuid,text,boolean,timestamptz,jsonb,text),
  agent_api.request_placement_check(uuid,text,timestamptz,text,uuid),agent_api.placement_summary(timestamptz,timestamptz)
  FROM PUBLIC,prospection95_agent,prospection95_crm;
GRANT EXECUTE ON FUNCTION app.request_placement_check(uuid,text,timestamptz,text,uuid,text,boolean),
  app.claim_placement_check(text[],boolean),app.prepare_placement_send(uuid,uuid,text,timestamptz,timestamptz,jsonb),
  app.placement_send_ready(uuid,uuid),app.finish_placement_smtp(uuid,uuid,text,text,text[],text[]),
  app.save_placement_report(uuid,uuid,text,boolean,timestamptz,jsonb,text) TO prospection95_app;
GRANT EXECUTE ON FUNCTION agent_api.request_placement_check(uuid,text,timestamptz,text,uuid) TO prospection95_agent;
GRANT EXECUTE ON FUNCTION agent_api.placement_summary(timestamptz,timestamptz) TO prospection95_agent,prospection95_app;

INSERT INTO app.schema_migrations(version) VALUES('050_placement_checks') ON CONFLICT(version) DO NOTHING;
COMMIT;
