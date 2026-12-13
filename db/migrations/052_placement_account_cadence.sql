BEGIN;

CREATE SEQUENCE app.placement_phase_sequence;

CREATE TABLE app.placement_account_policies (
  account_id uuid NOT NULL REFERENCES app.gmail_accounts(id),
  service text NOT NULL REFERENCES app.placement_services(code),
  phase smallint NOT NULL DEFAULT ((nextval('app.placement_phase_sequence')-1)%7)::smallint CHECK (phase BETWEEN 0 AND 6),
  enrolled_on date NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'Europe/Paris')::date,
  last_scheduled_on date,
  owner_target smallint CHECK (owner_target BETWEEN 0 AND 7),
  agent_target smallint CHECK (agent_target BETWEEN 1 AND 7),
  agent_until timestamptz,
  agent_reason text,
  PRIMARY KEY(account_id,service),
  CHECK ((agent_target IS NULL AND agent_until IS NULL AND agent_reason IS NULL)
    OR (agent_target IS NOT NULL AND agent_until IS NOT NULL AND agent_reason IS NOT NULL))
);

CREATE FUNCTION app.placement_calendar_day(p_from date,p_target integer,p_phase integer)
RETURNS date LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
  SELECT p_from+offset_days
  FROM generate_series(0,6) AS days(offset_days)
  WHERE mod((extract(isodow FROM p_from+offset_days)::integer-1-p_phase+7)*p_target,7)<p_target
  ORDER BY offset_days LIMIT 1;
$$;

CREATE FUNCTION app.placement_effective_target(p_owner smallint,p_agent smallint,p_until timestamptz,p_at timestamptz)
RETURNS smallint LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT coalesce(p_owner,CASE WHEN p_until>p_at THEN p_agent END,3::smallint);
$$;

CREATE VIEW agent_api.placement_cadence WITH (security_barrier=true) AS
 SELECT a.id AS account_id,s.code AS service,p.owner_target,
  app.placement_effective_target(p.owner_target,p.agent_target,p.agent_until,now()) AS target_per_week,
  CASE WHEN p.owner_target IS NULL AND p.agent_until>now() THEN p.agent_until END AS adjusted_until,
  CASE WHEN p.owner_target IS NULL AND p.agent_until>now() THEN p.agent_reason END AS adjustment_reason,
  CASE WHEN p.phase IS NOT NULL THEN app.placement_calendar_day(
    greatest(p.enrolled_on,p.last_scheduled_on+1),
    app.placement_effective_target(p.owner_target,p.agent_target,p.agent_until,now()),p.phase) END AS due_on,
  pending.next_action_at,
  CASE WHEN NOT s.automatic_enabled THEN 'service_disabled'
    WHEN p.owner_target=0 THEN 'account_disabled'
    WHEN a.status<>'active' OR a.paused_at IS NOT NULL OR a.credential_id IS NULL OR a.smtp_verified_at IS NULL
      THEN 'account_unavailable'
    WHEN g.emergency_stop OR NOT g.outbound_enabled THEN 'sending_disabled'
    WHEN s.create_blocked_until>now() THEN 'provider_delayed'
    WHEN pending.status IS NOT NULL THEN pending.status
    ELSE 'scheduled' END AS state
 FROM app.gmail_accounts a
 CROSS JOIN app.placement_services s
 JOIN app.settings g ON g.singleton
 LEFT JOIN app.placement_account_policies p ON p.account_id=a.id AND p.service=s.code
 LEFT JOIN LATERAL (
   SELECT c.next_action_at,c.status FROM app.placement_checks c
   WHERE c.account_id=a.id AND c.service=s.code AND c.status IN ('queued','allocating','sending','observing')
 ) pending ON true
 WHERE a.deleted_at IS NULL AND a.role<>'test_inbox' AND s.code='email_spam_tester';

CREATE FUNCTION app.set_placement_target(p_account uuid,p_service text,p_target smallint,p_actor text,p_request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,audit AS $$
DECLARE previous smallint;
BEGIN
  IF p_service IS DISTINCT FROM 'email_spam_tester'
     OR (p_target IS NOT NULL AND p_target NOT BETWEEN 0 AND 7) THEN
    RAISE EXCEPTION 'invalid_placement_target' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM app.gmail_accounts WHERE id=p_account AND deleted_at IS NULL AND role<>'test_inbox' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'placement_sender_not_available'; END IF;
  SELECT owner_target INTO previous FROM app.placement_account_policies WHERE account_id=p_account AND service=p_service;
  UPDATE app.placement_account_policies SET owner_target=p_target,agent_target=NULL,agent_until=NULL,agent_reason=NULL
    WHERE account_id=p_account AND service=p_service;
  IF NOT FOUND THEN
    INSERT INTO app.placement_account_policies(account_id,service,owner_target) VALUES(p_account,p_service,p_target);
  END IF;
  IF p_target=0 THEN
    UPDATE app.placement_checks SET status='failed',error_code='placement_account_cadence_disabled'
    WHERE account_id=p_account AND service=p_service AND agent_run_id IS NOT NULL AND status='queued';
  END IF;
  PERFORM audit.log_event('user',p_actor,p_request,'placement_target_changed','gmail_account',p_account::text,
    jsonb_build_object('target',previous),jsonb_build_object('target',p_target),jsonb_build_object('service',p_service));
END;
$$;

CREATE FUNCTION agent_api.adjust_placement_target(p_account uuid,p_target smallint,p_until timestamptz,p_reason text,p_run uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,audit AS $$
DECLARE current_policy app.placement_account_policies;
BEGIN
  IF p_target IS NULL OR p_target NOT BETWEEN 1 AND 7
    OR p_until IS NULL OR p_until<=clock_timestamp() OR p_until>clock_timestamp()+interval '14 days'
    OR coalesce(length(btrim(p_reason)),0) NOT BETWEEN 12 AND 1000 THEN
    RAISE EXCEPTION 'invalid_placement_adjustment' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM audit.agent_runs WHERE id=p_run AND status='running' AND agent_type='deliverability') THEN
    RAISE EXCEPTION 'deliverability_run_not_active';
  END IF;
  PERFORM 1 FROM app.gmail_accounts WHERE id=p_account AND smtp_verified_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND OR NOT app.placement_sender_ready(p_account,true) THEN
    RAISE EXCEPTION 'placement_sender_not_available';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM app.placement_services WHERE code='email_spam_tester' AND automatic_enabled) THEN
    RAISE EXCEPTION 'placement_service_not_available';
  END IF;
  -- Row lock on the sender serializes an owner edit with this decision.
  SELECT * INTO current_policy FROM app.placement_account_policies
    WHERE account_id=p_account AND service='email_spam_tester';
  IF current_policy.owner_target IS NOT NULL THEN RAISE EXCEPTION 'placement_target_set_by_owner'; END IF;
  UPDATE app.placement_account_policies SET agent_target=p_target,agent_until=p_until,agent_reason=btrim(p_reason)
    WHERE account_id=p_account AND service='email_spam_tester';
  IF NOT FOUND THEN
    INSERT INTO app.placement_account_policies(account_id,service,agent_target,agent_until,agent_reason)
      VALUES(p_account,'email_spam_tester',p_target,p_until,btrim(p_reason));
  END IF;
  PERFORM audit.log_event('deliverability_agent','deliverability',p_run,'placement_target_adjusted','gmail_account',p_account::text,
    jsonb_build_object('target',current_policy.agent_target,'until',current_policy.agent_until),
    jsonb_build_object('target',p_target,'until',p_until),jsonb_build_object('service','email_spam_tester','reason',btrim(p_reason)));
END;
$$;

CREATE FUNCTION app.plan_placement_day(p_at timestamptz)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,audit,agent_api AS $$
DECLARE
  day_paris date := (p_at AT TIME ZONE 'Europe/Paris')::date;
  day_utc timestamptz := date_trunc('day',p_at,'UTC');
  run_key text := 'placement-scheduler:email_spam_tester:'||day_paris::text;
  provider app.placement_services;
  placement_run uuid;
  candidate record;
  queued_count integer := 0;
  capacity integer;
BEGIN
  IF (p_at AT TIME ZONE 'Europe/Paris')::time<time '08:00'
    OR NOT EXISTS(SELECT 1 FROM app.settings WHERE singleton AND outbound_enabled AND NOT emergency_stop)
    OR NOT pg_try_advisory_xact_lock(hashtext('app.plan_placement_day'))
    OR EXISTS(SELECT 1 FROM audit.agent_runs WHERE agent_type='deliverability' AND idempotency_key=run_key) THEN
    RETURN 0;
  END IF;
  SELECT * INTO provider FROM app.placement_services WHERE code='email_spam_tester'
    AND automatic_enabled AND (create_blocked_until IS NULL OR create_blocked_until<=p_at);
  IF NOT FOUND THEN RETURN 0; END IF;

  INSERT INTO app.placement_account_policies(account_id,service,enrolled_on)
  SELECT a.id,provider.code,day_paris FROM app.gmail_accounts a
  WHERE a.smtp_verified_at IS NOT NULL AND app.placement_sender_ready(a.id,true)
    AND NOT EXISTS (SELECT 1 FROM app.placement_account_policies p WHERE p.account_id=a.id AND p.service=provider.code)
  ORDER BY a.created_at,a.id
  ON CONFLICT(account_id,service) DO NOTHING;

  SELECT greatest(0,provider.daily_test_budget-count(*))::integer INTO capacity FROM app.placement_checks c
  WHERE c.service=provider.code AND ((c.status<>'queued' AND c.started_at>=day_utc AND c.started_at<day_utc+interval '24 hours')
    OR (c.status='queued' AND c.next_action_at<day_utc+interval '24 hours'));

  placement_run:=agent_api.begin_run('deliverability',run_key,run_key);
  FOR candidate IN
    SELECT p.account_id, calendar.due_on, greatest(p_at,recent.latest_start+interval '24 hours') AS next_action
    FROM app.placement_account_policies p JOIN app.gmail_accounts a ON a.id=p.account_id
    CROSS JOIN LATERAL (
      SELECT app.placement_effective_target(p.owner_target,p.agent_target,p.agent_until,p_at) AS target
    ) preference
    CROSS JOIN LATERAL (
      SELECT app.placement_calendar_day(greatest(p.enrolled_on,p.last_scheduled_on+1),preference.target,p.phase) AS due_on
    ) calendar
    CROSS JOIN LATERAL (
      SELECT count(*) AS started_count,max(c.started_at) AS latest_start
      FROM app.placement_checks c WHERE c.account_id=p.account_id AND c.service=provider.code
        AND c.started_at>=((day_paris-6)::timestamp AT TIME ZONE 'Europe/Paris')
    ) recent
    WHERE p.service=provider.code AND calendar.due_on<=day_paris
      AND recent.started_count<preference.target
      AND (recent.latest_start IS NULL OR (
        (recent.latest_start AT TIME ZONE 'Europe/Paris')::date<day_paris
        AND ((recent.latest_start+interval '24 hours') AT TIME ZONE 'Europe/Paris')::date<=day_paris
      ))
      AND a.smtp_verified_at IS NOT NULL AND app.placement_sender_ready(a.id,true)
      AND NOT EXISTS (SELECT 1 FROM app.placement_checks c
        WHERE c.account_id=p.account_id AND c.status IN ('queued','allocating','sending','observing'))
    ORDER BY calendar.due_on,recent.latest_start NULLS FIRST,p.account_id LIMIT capacity
  LOOP
    BEGIN
      PERFORM app.request_placement_check(candidate.account_id,provider.code,candidate.next_action,
        'placement:email_spam_tester:'||candidate.account_id::text||':'||day_paris::text,placement_run,NULL,false);
      UPDATE app.placement_account_policies SET last_scheduled_on=day_paris
        WHERE account_id=candidate.account_id AND service=provider.code;
      queued_count:=queued_count+1;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT IN ('placement_cooldown','placement_sender_not_available','placement_sending_disabled',
        'placement_service_not_available','placement_account_cadence_disabled') THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM agent_api.complete_run(placement_run,'completed',
    jsonb_build_object('service',provider.code,'date',day_paris,'queued',queued_count,'capacity',capacity),NULL);
  RETURN queued_count;
END;
$$;

CREATE FUNCTION app.placement_next_wake(p_at timestamptz,p_allow_send boolean)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app,audit AS $$
  WITH local_day AS (
    SELECT (p_at AT TIME ZONE 'Europe/Paris')::date AS paris
  ), planning AS (
    SELECT CASE WHEN p_allow_send AND s.automatic_enabled AND g.outbound_enabled AND NOT g.emergency_stop THEN
      greatest(
        (CASE WHEN EXISTS (SELECT 1 FROM audit.agent_runs
          WHERE agent_type='deliverability' AND idempotency_key='placement-scheduler:email_spam_tester:'||d.paris::text)
          THEN (d.paris+1)+time '08:00' ELSE d.paris+time '08:00' END) AT TIME ZONE 'Europe/Paris',
        s.create_blocked_until)
      END AS due_at
    FROM local_day d CROSS JOIN app.placement_services s JOIN app.settings g ON g.singleton
    WHERE s.code='email_spam_tester'
  ), queue AS (
    SELECT min(CASE
      WHEN c.status IN ('allocating','sending') THEN c.lease_expires_at
      WHEN c.status='observing' THEN least(c.expires_at,greatest(c.next_action_at,s.read_blocked_until,c.lease_expires_at))
      WHEN p_allow_send AND (NOT s.publishes_results OR c.public_results_accepted)
        AND (c.agent_run_id IS NULL OR s.automatic_enabled AND coalesce(p.owner_target,3)>0)
        AND app.placement_sender_ready(c.account_id,c.agent_run_id IS NULL OR c.service='email_spam_tester')
        THEN greatest(c.next_action_at,s.create_blocked_until)
      END) AS due_at
    FROM app.placement_checks c JOIN app.placement_services s ON s.code=c.service
    LEFT JOIN app.placement_account_policies p ON p.account_id=c.account_id AND p.service=c.service
    WHERE c.status IN ('queued','allocating','sending','observing')
  )
  SELECT least((SELECT due_at FROM planning),(SELECT due_at FROM queue));
$$;

CREATE OR REPLACE FUNCTION app.request_placement_check(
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
  IF p_run IS NOT NULL AND EXISTS (SELECT 1 FROM app.placement_account_policies p
    WHERE p.account_id=p_account AND p.service=service.code AND owner_target=0) THEN
    RAISE EXCEPTION 'placement_account_cadence_disabled';
  END IF;
  IF EXISTS(SELECT 1 FROM app.placement_checks WHERE account_id=p_account AND
    (status IN ('queued','allocating','sending','observing') OR started_at>greatest(clock_timestamp(),p_due)-interval '24 hours')) THEN
    RAISE EXCEPTION 'placement_cooldown';
  END IF;
  INSERT INTO app.placement_checks(account_id,service,agent_run_id,requested_by,public_results_accepted,idempotency_key,next_action_at)
  VALUES(p_account,service.code,p_run,p_actor,service.publishes_results,p_key,greatest(clock_timestamp(),p_due))
  RETURNING * INTO existing;
  RETURN existing.id;
END;
$$;

CREATE OR REPLACE FUNCTION app.claim_placement_check(p_services text[],p_allow_send boolean)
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
      AND (c.agent_run_id IS NULL OR s.automatic_enabled AND NOT EXISTS (
        SELECT 1 FROM app.placement_account_policies p WHERE p.account_id=c.account_id AND p.service=c.service AND p.owner_target=0))
      AND (NOT s.publishes_results OR c.public_results_accepted)
      AND (s.create_blocked_until IS NULL OR s.create_blocked_until<=clock_timestamp())
      AND app.placement_sender_ready(c.account_id, c.agent_run_id IS NULL OR c.service='email_spam_tester')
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

CREATE OR REPLACE FUNCTION app.placement_send_ready(p_check uuid,p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT EXISTS(SELECT 1 FROM app.placement_checks c JOIN app.placement_services s ON s.code=c.service
    WHERE c.id=p_check AND c.status='sending' AND c.lease_token=p_lease AND c.lease_expires_at>clock_timestamp()
      AND c.send_deadline>clock_timestamp() AND (c.agent_run_id IS NULL OR s.automatic_enabled AND NOT EXISTS (
        SELECT 1 FROM app.placement_account_policies p WHERE p.account_id=c.account_id AND p.service=c.service AND p.owner_target=0))
      AND (NOT s.publishes_results OR c.public_results_accepted)
      AND app.placement_sender_ready(c.account_id, c.agent_run_id IS NULL OR c.service='email_spam_tester'));
$$;

REVOKE ALL ON app.placement_account_policies,app.placement_phase_sequence FROM PUBLIC,prospection95_agent,prospection95_crm;
REVOKE ALL ON agent_api.placement_cadence FROM PUBLIC,prospection95_crm;
GRANT SELECT ON agent_api.placement_cadence TO prospection95_app,prospection95_agent;

REVOKE ALL ON FUNCTION app.placement_calendar_day(date,integer,integer),
  app.placement_effective_target(smallint,smallint,timestamptz,timestamptz),
  app.set_placement_target(uuid,text,smallint,text,uuid),app.plan_placement_day(timestamptz),
  app.placement_next_wake(timestamptz,boolean),agent_api.adjust_placement_target(uuid,smallint,timestamptz,text,uuid)
  FROM PUBLIC,prospection95_agent,prospection95_crm;
GRANT EXECUTE ON FUNCTION app.placement_calendar_day(date,integer,integer),
  app.placement_effective_target(smallint,smallint,timestamptz,timestamptz) TO prospection95_app,prospection95_agent;
GRANT EXECUTE ON FUNCTION app.set_placement_target(uuid,text,smallint,text,uuid),app.plan_placement_day(timestamptz),
  app.placement_next_wake(timestamptz,boolean) TO prospection95_app;
GRANT EXECUTE ON FUNCTION agent_api.adjust_placement_target(uuid,smallint,timestamptz,text,uuid) TO prospection95_agent;

INSERT INTO app.schema_migrations(version) VALUES('052_placement_account_cadence') ON CONFLICT(version) DO NOTHING;
COMMIT;
