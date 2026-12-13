DO $fixture$
DECLARE
  account uuid;
  credential uuid;
  other_day smallint := (extract(isodow FROM now() AT TIME ZONE 'Europe/Paris')::int % 7 + 1)::smallint;
  target_date date;
  planned_at timestamptz;
  run_id uuid;
  manual_check uuid;
  rejected boolean;
  planned integer;
  check_job record;
BEGIN
 BEGIN
  UPDATE app.gmail_accounts SET smtp_verified_at=NULL;
  UPDATE app.placement_checks SET status='failed' WHERE status IN ('queued','allocating','sending','observing');
  UPDATE app.settings SET emergency_stop=false,outbound_enabled=true WHERE singleton;
  UPDATE app.placement_services SET automatic_enabled=true,create_blocked_until=NULL,daily_test_budget=20
    WHERE code='email_spam_tester';

  INSERT INTO vault.credentials(kind,label,ciphertext,nonce,auth_tag,key_version)
    VALUES('gmail_sender','placement cadence fixture',decode('01','hex'),decode(repeat('00',12),'hex'),
      decode(repeat('00',16),'hex'),1) RETURNING id INTO credential;

  FOR week_number IN 0..1 LOOP
    INSERT INTO app.gmail_accounts(email,role,status,credential_id,smtp_verified_at,send_days,timezone,
      daily_limit,warmup_daily_limit)
    SELECT 'placement-cadence-'||(week_number*5+i)||'@example.test','sender','active',credential,clock_timestamp(),
      ARRAY[other_day],'Europe/Paris',0,0 FROM generate_series(1,5) AS row(i);

    FOR weekday IN 0..6 LOOP
      target_date:=date '2026-10-12'+week_number*7+weekday;
      planned_at:=(target_date+time '08:00') AT TIME ZONE 'Europe/Paris';
      planned:=app.plan_placement_day(planned_at);
      IF (week_number=0 AND planned NOT BETWEEN 2 AND 3) OR (week_number=1 AND planned NOT BETWEEN 4 AND 5) THEN
        RAISE EXCEPTION 'fixture_daily_distribution: % planned on %',planned,target_date;
      END IF;
      IF app.plan_placement_day(planned_at)<>0 THEN RAISE EXCEPTION 'fixture_duplicate_daily_run'; END IF;
      IF weekday=6 THEN
        SELECT * INTO check_job FROM app.claim_placement_check(ARRAY['email_spam_tester'],true);
        IF check_job.status IS DISTINCT FROM 'allocating' THEN RAISE EXCEPTION 'fixture_sunday_not_claimed'; END IF;
      END IF;
      UPDATE app.placement_checks SET status='complete',started_at=planned_at,lease_token=NULL,lease_expires_at=NULL
        WHERE idempotency_key LIKE 'placement:email_spam_tester:%:'||target_date::text AND status IN ('queued','allocating');
    END LOOP;

    IF EXISTS(
      SELECT p.account_id FROM app.placement_account_policies p JOIN app.gmail_accounts a ON a.id=p.account_id
      LEFT JOIN app.placement_checks c ON c.account_id=p.account_id
        AND (c.started_at AT TIME ZONE 'Europe/Paris')::date BETWEEN target_date-6 AND target_date
      WHERE a.email LIKE 'placement-cadence-%@example.test' GROUP BY p.account_id HAVING count(c.id)<>3
    ) THEN RAISE EXCEPTION 'fixture_account_not_tested_three_times'; END IF;
  END LOOP;

  SELECT id INTO account FROM app.gmail_accounts WHERE email='placement-cadence-1@example.test';
  run_id:=agent_api.begin_run('deliverability','cadence-fixture','cadence-fixture');
  PERFORM agent_api.adjust_placement_target(account,5::smallint,clock_timestamp()+interval '3 days',
    'Mesure complémentaire sur la prochaine période',run_id);
  IF (SELECT target_per_week FROM agent_api.placement_cadence WHERE account_id=account)<>5 THEN
    RAISE EXCEPTION 'fixture_adjustment_not_visible';
  END IF;
  IF app.placement_effective_target(NULL,5::smallint,now()-interval '1 minute',now())<>3 THEN
    RAISE EXCEPTION 'fixture_expired_adjustment_not_reset';
  END IF;
  PERFORM app.set_placement_target(account,'email_spam_tester',0::smallint,'fixture',NULL);
  rejected:=false;
  BEGIN
    PERFORM agent_api.adjust_placement_target(account,2::smallint,clock_timestamp()+interval '3 days',
      'Mesure complémentaire sur la prochaine période',run_id);
  EXCEPTION WHEN raise_exception THEN rejected:=SQLERRM='placement_target_set_by_owner'; END;
  IF NOT rejected THEN RAISE EXCEPTION 'fixture_owner_target_overwritten'; END IF;

  manual_check:=app.request_placement_check(account,'email_spam_tester',NULL,'placement:cadence:manual',NULL,'fixture',true);
  UPDATE app.placement_checks SET next_action_at=timestamptz '2026-10-26 08:00 Europe/Paris' WHERE id=manual_check;
  UPDATE app.placement_services SET daily_test_budget=2 WHERE code='email_spam_tester';
  IF app.plan_placement_day(timestamptz '2026-10-26 08:00 Europe/Paris')<>1 THEN
    RAISE EXCEPTION 'fixture_service_budget_ignored';
  END IF;
  IF EXISTS(SELECT 1 FROM app.placement_checks
      WHERE status='queued' AND account_id=account AND agent_run_id IS NOT NULL) THEN
    RAISE EXCEPTION 'fixture_paused_frequency_enqueued';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM app.placement_checks WHERE id=manual_check AND status='queued') THEN
    RAISE EXCEPTION 'fixture_manual_test_lost';
  END IF;
  IF app.placement_next_wake(timestamptz '2026-10-26 08:00 Europe/Paris',true)
      IS DISTINCT FROM timestamptz '2026-10-26 08:00 Europe/Paris' THEN
    RAISE EXCEPTION 'fixture_queued_manual_test_hidden';
  END IF;

  UPDATE app.settings SET emergency_stop=true WHERE singleton;
  IF app.plan_placement_day(timestamptz '2026-10-27 08:00 Europe/Paris')<>0 THEN
    RAISE EXCEPTION 'fixture_emergency_stop_ignored';
  END IF;
  RAISE SQLSTATE 'P9501';
 EXCEPTION WHEN SQLSTATE 'P9501' THEN NULL;
 END;
END;
$fixture$;
