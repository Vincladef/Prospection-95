BEGIN;

ALTER TYPE vault.credential_kind ADD VALUE IF NOT EXISTS 'trulyinbox';
ALTER TABLE app.gmail_accounts
  ADD COLUMN delivery_mode text NOT NULL DEFAULT 'email_spam_tester'
    CHECK (delivery_mode IN ('email_spam_tester','bobwork','trulyinbox','off')),
  ADD COLUMN stop_pending text CHECK (stop_pending IN ('bobwork','trulyinbox')),
  ADD COLUMN truly_credential_id uuid UNIQUE REFERENCES vault.credentials(id),
  ADD CONSTRAINT one_warmup CHECK (stop_pending IS NULL OR delivery_mode IN ('email_spam_tester','off'));

-- A historical acknowledgement is a reason to check, never permission to start.
UPDATE app.gmail_accounts a SET
  delivery_mode=CASE WHEN role='test_inbox' THEN 'off' ELSE delivery_mode END,
  stop_pending=CASE WHEN role<>'test_inbox' AND (bobwork_setup_confirmed OR
    (SELECT warmup_state FROM app.bobwork_snapshots WHERE account_id=a.id ORDER BY observed_at DESC LIMIT 1)='active')
    THEN 'bobwork' END
WHERE deleted_at IS NULL;

CREATE TABLE app.delivery_mode_history (
  account_id uuid NOT NULL REFERENCES app.gmail_accounts(id),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  mode text NOT NULL,
  stop_pending text,
  PRIMARY KEY(account_id,changed_at)
);
INSERT INTO app.delivery_mode_history(account_id,mode,stop_pending)
  SELECT id,delivery_mode,stop_pending FROM app.gmail_accounts WHERE deleted_at IS NULL;

CREATE TABLE app.truly_daily (
  account_id uuid NOT NULL REFERENCES app.gmail_accounts(id),
  day date NOT NULL,
  source text NOT NULL CHECK(source IN ('manual','api')),
  sent integer NOT NULL CHECK(sent BETWEEN 0 AND 1000000),
  spam integer NOT NULL CHECK(spam BETWEEN 0 AND sent),
  delivered integer CHECK(delivered BETWEEN 0 AND sent),
  bounced integer CHECK(bounced BETWEEN 0 AND sent),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(account_id,day,source)
);
REVOKE ALL ON app.delivery_mode_history,app.truly_daily FROM PUBLIC,prospection95_agent,prospection95_crm;
GRANT SELECT ON app.delivery_mode_history TO prospection95_app;
GRANT SELECT,INSERT,UPDATE ON app.truly_daily TO prospection95_app;

CREATE FUNCTION app.record_delivery_mode() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.truly_credential_id IS DISTINCT FROM NEW.truly_credential_id THEN
    UPDATE vault.credentials SET retired_at=clock_timestamp()
      WHERE id=OLD.truly_credential_id AND kind::text='trulyinbox' AND retired_at IS NULL;
  END IF;
  IF TG_OP='INSERT' OR OLD.delivery_mode<>NEW.delivery_mode OR OLD.stop_pending IS DISTINCT FROM NEW.stop_pending THEN
    INSERT INTO app.delivery_mode_history(account_id,mode,stop_pending)
      VALUES(NEW.id,NEW.delivery_mode,NEW.stop_pending);
  END IF;
  IF TG_OP='UPDATE' AND (NEW.delivery_mode<>'email_spam_tester' OR NEW.role='test_inbox'
      OR NEW.deleted_at IS NOT NULL OR NEW.email<>OLD.email) THEN
    UPDATE app.placement_checks SET status='failed',error_code='placement_mode_changed',
      lease_token=NULL,lease_expires_at=NULL
      WHERE account_id=NEW.id AND status IN ('queued','allocating');
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.record_delivery_mode() FROM PUBLIC,prospection95_agent,prospection95_crm;
CREATE TRIGGER record_delivery_mode AFTER INSERT OR UPDATE OF delivery_mode,stop_pending,
  truly_credential_id,role,deleted_at,email ON app.gmail_accounts
FOR EACH ROW EXECUTE FUNCTION app.record_delivery_mode();

-- The same gate protects scheduling, GPT adjustments, claiming and the last SMTP check.
CREATE OR REPLACE FUNCTION app.placement_sender_ready(p_account uuid,p_manual boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT EXISTS(SELECT 1 FROM app.gmail_accounts a JOIN app.settings s ON s.singleton
  WHERE a.id=p_account AND a.delivery_mode='email_spam_tester' AND a.status='active' AND a.paused_at IS NULL AND a.deleted_at IS NULL
    AND a.role<>'test_inbox' AND a.credential_id IS NOT NULL AND s.outbound_enabled AND NOT s.emergency_stop
    AND (p_manual OR (extract(isodow FROM clock_timestamp() AT TIME ZONE a.timezone)::smallint=ANY(a.send_days)
    AND (clock_timestamp() AT TIME ZONE a.timezone)::time>=a.send_start
    AND (clock_timestamp() AT TIME ZONE a.timezone)::time<a.send_end)));
$$;

CREATE OR REPLACE VIEW agent_api.placement_cadence WITH (security_barrier=true) AS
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
 WHERE a.delivery_mode='email_spam_tester' AND a.deleted_at IS NULL AND a.role<>'test_inbox' AND s.code='email_spam_tester';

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
  IF account.id IS NULL OR account.delivery_mode<>'email_spam_tester' OR account.status<>'active' OR account.deleted_at IS NOT NULL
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

CREATE OR REPLACE FUNCTION app.set_placement_target(p_account uuid,p_service text,p_target smallint,p_actor text,p_request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,audit AS $$
DECLARE previous smallint;
BEGIN
  IF p_service IS DISTINCT FROM 'email_spam_tester'
     OR (p_target IS NOT NULL AND p_target NOT BETWEEN 0 AND 7) THEN
    RAISE EXCEPTION 'invalid_placement_target' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM app.gmail_accounts WHERE id=p_account AND delivery_mode='email_spam_tester' AND deleted_at IS NULL AND role<>'test_inbox' FOR UPDATE;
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

INSERT INTO app.schema_migrations(version) VALUES('053_deliverability_modes');
COMMIT;
