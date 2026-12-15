-- Disposable Neon validation branch only. Nothing here contacts an external service.
BEGIN;
DO $$
DECLARE
  account uuid;
  secret_id uuid;
  address text := gen_random_uuid() || '@example.invalid';
BEGIN
  INSERT INTO vault.credentials(kind,label,ciphertext,nonce,auth_tag,key_version)
  VALUES ('zimbra',address,decode('ff','hex'),gen_random_bytes(12),gen_random_bytes(16),1)
  RETURNING id INTO secret_id;

  BEGIN
    INSERT INTO app.gmail_accounts(email,credential_id) VALUES(address,secret_id);
    RAISE EXCEPTION 'credential mismatch allowed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'invalid_mail_credential' THEN RAISE; END IF;
  END;

  INSERT INTO app.gmail_accounts(email,mail_provider,credential_id,delivery_mode,truly_status)
    VALUES(address,'zimbra',secret_id,'trulyinbox','connected') RETURNING id INTO account;
  IF EXISTS(SELECT 1 FROM app.gmail_accounts WHERE id=account AND
    (status<>'configuring' OR smtp_verified_at IS NOT NULL OR imap_verified_at IS NOT NULL
      OR kernel_until IS NOT NULL OR truly_credential_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'unexpected automatic activation';
  END IF;

  BEGIN
    UPDATE app.gmail_accounts SET delivery_mode='bobwork' WHERE id=account;
    RAISE EXCEPTION 'retired mode enabled';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE app.gmail_accounts SET mail_provider='gmail' WHERE id=account;
    RAISE EXCEPTION 'credential redirection allowed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'immutable_mail_identity' THEN RAISE; END IF;
  END;

  INSERT INTO app.truly_daily(account_id,day,source,sent,spam) VALUES(account,current_date-1,'manual',12,0);
  INSERT INTO app.truly_kernel_reports(account_id,binding,state,period,metrics,observed_at)
    VALUES(account,account,'observed','7d','{"health":0}',now());
  UPDATE app.gmail_accounts SET delivery_mode='off', truly_status='unknown',deleted_at=now(),status='deleted' WHERE id=account;
  IF (SELECT count(*) FROM app.delivery_mode_history WHERE account_id=account) <> 2
    OR NOT EXISTS(SELECT FROM app.truly_daily WHERE account_id=account AND spam=0)
    OR NOT EXISTS(SELECT FROM app.truly_kernel_reports WHERE account_id=account AND metrics->>'health'='0')
  THEN RAISE EXCEPTION 'mail history lost'; END IF;
END;
$$;
ROLLBACK;
