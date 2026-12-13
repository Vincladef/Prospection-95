DO $fixture$
DECLARE
  account_id uuid;
  credential_id uuid;
  run_id uuid;
  attempt uuid;
  lease uuid;
  task record;
  other_day smallint := (extract(isodow FROM now() AT TIME ZONE 'Europe/Paris')::int % 7 + 1)::smallint;
BEGIN
 BEGIN
  UPDATE app.placement_checks SET status='failed' WHERE status IN ('queued','allocating','sending','observing');
  UPDATE app.settings SET emergency_stop=false,outbound_enabled=true WHERE singleton;
  UPDATE app.placement_services SET automatic_enabled=true,create_blocked_until=NULL
    WHERE code IN ('email_spam_tester','inbox_check');

  INSERT INTO vault.credentials(kind,label,ciphertext,nonce,auth_tag,key_version)
    VALUES('gmail_sender','placement schedule fixture',decode('01','hex'),decode(repeat('00',12),'hex'),
      decode(repeat('00',16),'hex'),1) RETURNING id INTO credential_id;
  INSERT INTO app.gmail_accounts(email,role,status,credential_id,send_days,timezone,daily_limit,warmup_daily_limit)
    VALUES('placement-schedule@example.test','sender','active',credential_id,ARRAY[other_day],'Europe/Paris',0,0)
    RETURNING id INTO account_id;
  run_id:=agent_api.begin_run('deliverability','placement-schedule-fixture','placement-schedule-fixture');

  attempt:=agent_api.request_placement_check(account_id,'inbox_check',NULL,'placement:fixture:inbox-check',run_id);
  IF EXISTS(SELECT 1 FROM app.claim_placement_check(ARRAY['inbox_check'],true)) THEN
    RAISE EXCEPTION 'fixture_inbox_check_ignored_its_schedule';
  END IF;
  UPDATE app.placement_checks SET status='failed' WHERE id=attempt;

  attempt:=agent_api.request_placement_check(account_id,'email_spam_tester',NULL,'placement:fixture:daily-email-spam-tester',run_id);
  IF EXISTS(SELECT 1 FROM app.claim_placement_check(ARRAY['email_spam_tester'],false)) THEN
    RAISE EXCEPTION 'fixture_production_send_gate_ignored';
  END IF;
  UPDATE app.placement_services SET create_blocked_until=clock_timestamp()+interval '1 hour' WHERE code='email_spam_tester';
  IF EXISTS(SELECT 1 FROM app.claim_placement_check(ARRAY['email_spam_tester'],true)) THEN
    RAISE EXCEPTION 'fixture_provider_backoff_ignored';
  END IF;
  UPDATE app.placement_services SET create_blocked_until=NULL WHERE code='email_spam_tester';

  SELECT * INTO task FROM app.claim_placement_check(ARRAY['email_spam_tester'],true);
  IF task.id IS DISTINCT FROM attempt OR task.status<>'allocating' THEN
    RAISE EXCEPTION 'fixture_daily_diagnostic_still_uses_commercial_schedule';
  END IF;
  lease:=task.lease_token;
  IF NOT app.prepare_placement_send(attempt,lease,'fixture-report',clock_timestamp()+interval '30 min',
    clock_timestamp()+interval '1 day','[{"seed_key":"test-1","provider":"gmail"},{"seed_key":"test-2","provider":"outlook"}]') THEN
    RAISE EXCEPTION 'fixture_daily_diagnostic_not_prepared';
  END IF;
  IF NOT app.placement_send_ready(attempt,lease) THEN
    RAISE EXCEPTION 'fixture_daily_diagnostic_blocked_at_smtp';
  END IF;
  UPDATE app.gmail_accounts SET paused_at=clock_timestamp(),pause_source='manual' WHERE id=account_id;
  IF app.placement_send_ready(attempt,lease) THEN RAISE EXCEPTION 'fixture_account_pause_ignored'; END IF;
  UPDATE app.gmail_accounts SET paused_at=NULL,pause_source=NULL WHERE id=account_id;
  UPDATE app.placement_services SET automatic_enabled=false WHERE code='email_spam_tester';
  IF app.placement_send_ready(attempt,lease) THEN RAISE EXCEPTION 'fixture_service_opt_out_ignored'; END IF;
  UPDATE app.placement_services SET automatic_enabled=true WHERE code='email_spam_tester';
  UPDATE app.settings SET emergency_stop=true WHERE singleton;
  IF app.placement_send_ready(attempt,lease) THEN RAISE EXCEPTION 'fixture_emergency_stop_ignored'; END IF;

  RAISE SQLSTATE 'P9501';
 EXCEPTION WHEN SQLSTATE 'P9501' THEN NULL;
 END;
END;
$fixture$;
