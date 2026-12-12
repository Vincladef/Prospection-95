DO $fixture$
DECLARE account uuid; key_id uuid; task record; attempt uuid; token uuid; blocked boolean; row record;
BEGIN
 BEGIN
  UPDATE app.placement_checks SET status='failed' WHERE status IN ('queued','allocating','sending','observing');
  UPDATE app.settings SET emergency_stop=false,outbound_enabled=true WHERE singleton;
  INSERT INTO vault.credentials(kind,label,ciphertext,nonce,auth_tag,key_version)
    VALUES('gmail_sender','placement fixture',decode('01','hex'),decode(repeat('00',12),'hex'),
      decode(repeat('00',16),'hex'),1) RETURNING id INTO key_id;
  INSERT INTO app.gmail_accounts(email,role,status,credential_id,daily_limit,warmup_daily_limit)
    VALUES('placement-fixture@example.test','sender','active',key_id,0,0) RETURNING id INTO account;

  blocked:=false;
  BEGIN PERFORM app.request_placement_check(account,'email_spam_tester',NULL,'placement:fixture:blocked',NULL,'fixture',false);
  EXCEPTION WHEN raise_exception THEN blocked:=SQLERRM='placement_public_consent_required'; END;
  IF NOT blocked THEN RAISE EXCEPTION 'fixture_consent_not_enforced'; END IF;

  attempt:=app.request_placement_check(account,NULL,NULL,'placement:fixture:accepted',NULL,'fixture',true);
  IF attempt<>app.request_placement_check(account,NULL,NULL,'placement:fixture:accepted',NULL,'fixture',true) THEN
    RAISE EXCEPTION 'fixture_placement_idempotency_failed';
  END IF;
  SELECT * INTO task FROM app.claim_placement_check(ARRAY['email_spam_tester'],true);
  IF task.id IS DISTINCT FROM attempt OR task.status<>'allocating' THEN RAISE EXCEPTION 'fixture_not_claimed'; END IF;
  token:=task.lease_token;
  IF NOT app.prepare_placement_send(attempt,token,'private-fixture-token',clock_timestamp()+interval '30 min',
    clock_timestamp()+interval '1 day','[{"seed_key":"test-1","provider":"gmail"},{"seed_key":"test-2","provider":"gmail"},{"seed_key":"test-3","provider":"outlook"}]') THEN
    RAISE EXCEPTION 'fixture_not_prepared'; END IF;
  IF NOT app.placement_send_ready(attempt,token) THEN RAISE EXCEPTION 'fixture_commercial_limit_blocked_diagnostic'; END IF;
  UPDATE app.settings SET emergency_stop=true WHERE singleton;
  IF app.placement_send_ready(attempt,token) THEN RAISE EXCEPTION 'fixture_emergency_stop_ignored'; END IF;
  UPDATE app.settings SET emergency_stop=false WHERE singleton;
  IF NOT app.finish_placement_smtp(attempt,token,'accepted',NULL,ARRAY['test-1','test-2','test-3'],ARRAY[]::text[]) THEN
    RAISE EXCEPTION 'fixture_smtp_not_saved'; END IF;

  UPDATE app.placement_checks SET next_action_at=clock_timestamp() WHERE id=attempt;
  SELECT * INTO task FROM app.claim_placement_check(ARRAY['email_spam_tester'],false);
  IF task.id IS DISTINCT FROM attempt OR task.status<>'observing' THEN RAISE EXCEPTION 'fixture_report_not_claimed'; END IF;
  IF NOT app.save_placement_report(attempt,task.lease_token,'complete',true,clock_timestamp(),
    '[{"seed_key":"test-1","outcome":"inbox"},{"seed_key":"test-2","outcome":"spam"},{"seed_key":"test-3","outcome":"not_received"}]',NULL) THEN
    RAISE EXCEPTION 'fixture_report_not_saved'; END IF;

  SELECT * INTO row FROM agent_api.placement_summary(clock_timestamp()-interval '1 day',clock_timestamp())
   WHERE account_id=account AND mailbox_provider IS NULL;
  IF row.spam_rate IS DISTINCT FROM 0.5::double precision OR row.measured_checks<>1 OR row.not_received<>1
     OR row.lower_bound<>0 OR row.upper_bound<>1 THEN RAISE EXCEPTION 'fixture_placement_summary_wrong'; END IF;
  IF NOT EXISTS(SELECT 1 FROM agent_api.deliverability_evidence WHERE kind='placement' AND id=attempt) THEN
    RAISE EXCEPTION 'fixture_placement_evidence_missing'; END IF;
  IF has_table_privilege('prospection95_agent','app.placement_checks','SELECT')
     OR has_function_privilege('prospection95_agent','app.claim_placement_check(text[],boolean)','EXECUTE') THEN
    RAISE EXCEPTION 'fixture_private_placement_data_exposed'; END IF;

  RAISE SQLSTATE 'P9501';
 EXCEPTION WHEN SQLSTATE 'P9501' THEN NULL;
 END;
END;
$fixture$;
