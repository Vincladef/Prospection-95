DO $fixture$
DECLARE
  account uuid; credential uuid; job uuid; token uuid; blocked boolean; run_id uuid;
BEGIN
 BEGIN
  UPDATE app.placement_checks SET status='failed' WHERE status IN ('queued','allocating','sending','observing');
  UPDATE app.settings SET emergency_stop=false,outbound_enabled=true WHERE singleton;
  UPDATE app.placement_services SET automatic_enabled=true,create_blocked_until=NULL WHERE code='email_spam_tester';
  INSERT INTO vault.credentials(kind,label,ciphertext,nonce,auth_tag,key_version)
    VALUES('gmail_sender','modes fixture',decode('01','hex'),decode(repeat('00',12),'hex'),
      decode(repeat('00',16),'hex'),1) RETURNING id INTO credential;
  INSERT INTO app.gmail_accounts(email,role,status,credential_id,smtp_verified_at)
    VALUES('modes@example.test','sender','active',credential,now()) RETURNING id INTO account;
  PERFORM app.set_placement_target(account,'email_spam_tester',4::smallint,'fixture',NULL);
  job:=app.request_placement_check(account,NULL,NULL,'modes:queued',NULL,'fixture',true);
  UPDATE app.gmail_accounts SET delivery_mode='bobwork' WHERE id=account;
  IF NOT EXISTS(SELECT 1 FROM app.placement_checks WHERE id=job AND status='failed')
    OR EXISTS(SELECT 1 FROM agent_api.placement_cadence WHERE account_id=account) THEN
    RAISE EXCEPTION 'fixture_mode_queued';
  END IF;
  UPDATE app.gmail_accounts SET delivery_mode='off',stop_pending='bobwork' WHERE id=account;
  BEGIN
    UPDATE app.gmail_accounts SET delivery_mode='trulyinbox' WHERE id=account;
    RAISE EXCEPTION 'fixture_warmup_overlap';
  EXCEPTION WHEN check_violation THEN NULL; END;
  UPDATE app.gmail_accounts SET delivery_mode='trulyinbox',stop_pending=NULL WHERE id=account;
  blocked:=false;
  BEGIN PERFORM app.request_placement_check(account,NULL,NULL,'modes:manual',NULL,'fixture',true);
  EXCEPTION WHEN raise_exception THEN blocked:=SQLERRM='placement_sender_not_available'; END;
  IF NOT blocked THEN RAISE EXCEPTION 'fixture_manual'; END IF;
  run_id:=agent_api.begin_run('deliverability','modes-fixture','modes-fixture');
  blocked:=false;
  BEGIN PERFORM agent_api.adjust_placement_target(account,6::smallint,now()+interval '1 day','Fixture de validation',run_id);
  EXCEPTION WHEN raise_exception THEN blocked:=SQLERRM='placement_sender_not_available'; END;
  IF NOT blocked THEN RAISE EXCEPTION 'fixture_agent'; END IF;
  INSERT INTO app.truly_daily(account_id,day,source,sent,spam) VALUES
    (account,current_date-1,'manual',10,2),(account,current_date-1,'api',10,3);
  UPDATE app.gmail_accounts SET delivery_mode='email_spam_tester' WHERE id=account;
  IF (SELECT target_per_week FROM agent_api.placement_cadence WHERE account_id=account) IS DISTINCT FROM 4
    OR (SELECT count(*) FROM app.truly_daily WHERE account_id=account)<>2 THEN RAISE EXCEPTION 'fixture_history'; END IF;
  job:=app.request_placement_check(account,NULL,NULL,'modes:reserved',NULL,'fixture',true);
  SELECT lease_token INTO token FROM app.claim_placement_check(ARRAY['email_spam_tester'],true) WHERE id=job;
  IF token IS NULL THEN RAISE EXCEPTION 'fixture_claim'; END IF;
  UPDATE app.gmail_accounts SET delivery_mode='off' WHERE id=account;
  IF app.prepare_placement_send(job,token,'fixture',now()+interval '30 min',now()+interval '1 day','[]') THEN
    RAISE EXCEPTION 'fixture_allocated'; END IF;
  UPDATE app.gmail_accounts SET delivery_mode='email_spam_tester' WHERE id=account;
  UPDATE app.placement_checks SET started_at=now()-interval '25 hours' WHERE id=job;
  job:=app.request_placement_check(account,NULL,NULL,'modes:sending',NULL,'fixture',true);
  SELECT lease_token INTO token FROM app.claim_placement_check(ARRAY['email_spam_tester'],true) WHERE id=job;
  IF NOT app.prepare_placement_send(job,token,'fixture',now()+interval '30 min',now()+interval '1 day',
    '[{"seed_key":"a","provider":"gmail"},{"seed_key":"b","provider":"outlook"}]') THEN RAISE EXCEPTION 'fixture_send'; END IF;
  UPDATE app.gmail_accounts SET delivery_mode='off' WHERE id=account;
  IF app.placement_send_ready(job,token) THEN RAISE EXCEPTION 'fixture_smtp'; END IF;
  IF NOT app.finish_placement_smtp(job,token,'accepted',NULL,ARRAY['a','b'],ARRAY[]::text[]) THEN
    RAISE EXCEPTION 'fixture_inflight'; END IF;
  UPDATE app.placement_checks SET next_action_at=now() WHERE id=job;
  IF NOT EXISTS(SELECT 1 FROM app.claim_placement_check(ARRAY['email_spam_tester'],false)
    WHERE id=job AND status='observing') THEN RAISE EXCEPTION 'fixture_readback'; END IF;
  IF (SELECT count(*) FROM app.delivery_mode_history WHERE account_id=account)<>8 THEN RAISE EXCEPTION 'fixture_modes'; END IF;
  RAISE SQLSTATE 'P9501';
 EXCEPTION WHEN SQLSTATE 'P9501' THEN NULL;
 END;
END;
$fixture$;
