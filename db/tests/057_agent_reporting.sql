-- Disposable branch only. Roll back every synthetic observation.
DO $$
DECLARE
  account uuid;
  job record;
  run uuid;
  address text:=gen_random_uuid()||'@example.invalid';
BEGIN
  INSERT INTO app.gmail_accounts(email,mail_provider,delivery_mode,truly_status,kernel_profile_id,kernel_binding,kernel_until)
    VALUES(address,'zimbra','trulyinbox','connected',replace(address,'@','_at_'),gen_random_uuid(),'infinity')
    RETURNING id INTO account;
  run:=agent_api.begin_run('deliverability','fixture-057','fixture-057');
  SELECT * INTO job FROM agent_api.claim_truly_kernel(account,run);
  IF job.ticket IS NULL OR job.email<>address THEN RAISE EXCEPTION 'missing ticket'; END IF;
  IF NOT agent_api.record_truly_kernel(job.ticket,run,'observed','7d','{"sent":4,"spam":0}')
    OR EXISTS(SELECT FROM agent_api.truly_kernel_due WHERE account_id=account)
    THEN RAISE EXCEPTION 'wrong daily scope'; END IF;
  UPDATE app.truly_kernel_reports SET requested_at=now()-interval '1 day' WHERE id=job.ticket;
  IF NOT EXISTS(SELECT FROM agent_api.truly_kernel_due WHERE account_id=account)
    THEN RAISE EXCEPTION 'daily reading missing'; END IF;
  INSERT INTO app.truly_daily(account_id,day,source,sent,spam) VALUES
    (account,current_date-2,'api',5,0),(account,current_date-2,'manual',12,4);
  IF (SELECT count(*) FROM agent_api.truly_observations WHERE account_id=account)<>2
    OR NOT EXISTS(SELECT FROM agent_api.truly_observations WHERE account_id=account AND source='api' AND metrics->>'spam'='0')
    THEN RAISE EXCEPTION 'duplicate source'; END IF;
  UPDATE app.gmail_accounts SET delivery_mode='off',truly_status='unknown',kernel_until=NULL WHERE id=account;
  IF EXISTS(SELECT FROM agent_api.truly_observations WHERE account_id=account)
    OR EXISTS(SELECT FROM agent_api.truly_tracking WHERE account_id=account)
    OR EXISTS(SELECT FROM agent_api.truly_kernel_due WHERE account_id=account)
    THEN RAISE EXCEPTION 'opt-out ignored'; END IF;
  RAISE SQLSTATE 'PT057';
EXCEPTION WHEN SQLSTATE 'PT057' THEN NULL;
END;
$$;
