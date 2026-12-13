DO $fixture$
DECLARE
  account uuid; active_run uuid; job record; other_run uuid;
BEGIN
 BEGIN
  INSERT INTO app.gmail_accounts(email,delivery_mode,kernel_profile_id,kernel_binding)
    VALUES('kernel-test@example.test','trulyinbox','fixture-profile-054',gen_random_uuid()) RETURNING id INTO account;
  active_run:=agent_api.begin_run('deliverability','fixture-kernel','fixture-kernel');
  IF EXISTS(SELECT 1 FROM agent_api.claim_truly_kernel(account,active_run)) THEN RAISE EXCEPTION 'manual_profile_visible'; END IF;
  BEGIN
    INSERT INTO app.gmail_accounts(email,delivery_mode,kernel_profile_id,kernel_binding)
      VALUES('kernel-other@example.test','trulyinbox','fixture-profile-054',gen_random_uuid());
    RAISE EXCEPTION 'profile_shared';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  UPDATE app.gmail_accounts SET kernel_until=current_date+30 WHERE id=account;
  BEGIN
    PERFORM agent_api.claim_truly_kernel(account,gen_random_uuid());
    RAISE EXCEPTION 'invalid_run';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'deliverability_run_not_active' THEN RAISE; END IF; END;
  SELECT * INTO job FROM agent_api.claim_truly_kernel(account,active_run);
  IF job.profile_id IS DISTINCT FROM 'fixture-profile-054' OR job.email<>'kernel-test@example.test' THEN RAISE EXCEPTION 'wrong_binding'; END IF;
  IF EXISTS(SELECT 1 FROM agent_api.claim_truly_kernel(account,active_run)) THEN RAISE EXCEPTION 'duplicate_claim'; END IF;
  BEGIN
    PERFORM agent_api.record_truly_kernel(job.ticket,active_run,'observed','7d','{"spam_pct":101}');
    RAISE EXCEPTION 'invalid_rate_accepted';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'invalid_metric_range' THEN RAISE; END IF; END;
  BEGIN
    PERFORM agent_api.record_truly_kernel(job.ticket,active_run,'observed','7d','{"token":1}');
    RAISE EXCEPTION 'unexpected_key_allowed';
  EXCEPTION WHEN check_violation THEN NULL; END;
  IF NOT agent_api.record_truly_kernel(job.ticket,active_run,'observed','7d','{"sent":10,"spam":0}')
    OR NOT agent_api.record_truly_kernel(job.ticket,active_run,'observed','7d','{"sent":10,"spam":0}')
    OR agent_api.record_truly_kernel(job.ticket,active_run,'observed','7d','{"sent":10,"spam":3}')
    THEN RAISE EXCEPTION 'idempotence'; END IF;
  IF EXISTS(SELECT 1 FROM agent_api.truly_kernel_due WHERE account_id=account) THEN RAISE EXCEPTION 'double_read'; END IF;
  UPDATE app.truly_kernel_reports SET requested_at=now()-interval '7 days' WHERE id=job.ticket;
  other_run:=agent_api.begin_run('deliverability','fixture-week2','fixture-week2');
  SELECT * INTO job FROM agent_api.claim_truly_kernel(account,other_run);
  IF job.ticket IS NULL OR NOT agent_api.record_truly_kernel(job.ticket,other_run,'expired',NULL,'{}')
    THEN RAISE EXCEPTION 'expiry_not_saved'; END IF;
  UPDATE app.truly_kernel_reports SET requested_at=requested_at-interval '8 days' WHERE account_id=account;
  IF EXISTS(SELECT 1 FROM agent_api.truly_kernel_due WHERE account_id=account) THEN RAISE EXCEPTION 'expired_session_retried'; END IF;
  UPDATE app.gmail_accounts SET kernel_binding=gen_random_uuid() WHERE id=account;
  other_run:=agent_api.begin_run('deliverability','fixture-week3','fixture-week3');
  SELECT * INTO job FROM agent_api.claim_truly_kernel(account,other_run);
  IF job.ticket IS NULL THEN RAISE EXCEPTION 'reconnect_not_due'; END IF;
  UPDATE app.gmail_accounts SET kernel_until=NULL,delivery_mode='off' WHERE id=account;
  IF agent_api.record_truly_kernel(job.ticket,other_run,'observed','unknown','{"health":80}') THEN RAISE EXCEPTION 'late_result'; END IF;
  IF (SELECT count(*) FROM app.truly_kernel_reports WHERE account_id=account)<>3 THEN RAISE EXCEPTION 'history_lost'; END IF;
  RAISE SQLSTATE 'P9501';
 EXCEPTION WHEN SQLSTATE 'P9501' THEN NULL;
 END;
END;
$fixture$;
