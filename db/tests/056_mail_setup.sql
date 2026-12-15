-- Run on a disposable branch. Keep all test rows inside a rolled-back subtransaction.
BEGIN;
DO $$
DECLARE
  account uuid;
  secret_id uuid;
  address text := gen_random_uuid() || '@example.invalid';
BEGIN
  INSERT INTO app.gmail_accounts(email) VALUES(address) RETURNING id INTO account;
  BEGIN
    UPDATE app.gmail_accounts SET role='test_inbox' WHERE id=account;
    RAISE EXCEPTION 'receiver role allowed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE app.gmail_accounts SET stop_pending='bobwork' WHERE id=account;
    RAISE EXCEPTION 'obsolete confirmation allowed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO app.test_inboxes(email,provider,enabled) VALUES(address,'gmail',true);
    RAISE EXCEPTION 'receiver enabled';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO vault.credentials(kind,label,ciphertext,nonce,auth_tag,key_version)
  VALUES ('test_inbox',address,decode('ff','hex'),gen_random_bytes(12),gen_random_bytes(16),1)
  RETURNING id INTO secret_id;
  BEGIN
    UPDATE app.gmail_accounts SET credential_id=secret_id WHERE id=account;
    RAISE EXCEPTION 'test credential accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'invalid_mail_credential' THEN RAISE; END IF;
  END;
  UPDATE app.gmail_accounts SET delivery_mode='trulyinbox' WHERE id=account;
  IF (SELECT count(*) FROM app.delivery_mode_history WHERE account_id=account) <> 2
    OR NOT EXISTS(SELECT FROM app.gmail_accounts WHERE id=account AND truly_status='unknown'
      AND status='configuring' AND truly_declared_at IS NULL)
  THEN RAISE EXCEPTION 'invalid local tracking state'; END IF;
  RAISE EXCEPTION USING ERRCODE='PT056';
EXCEPTION WHEN SQLSTATE 'PT056' THEN NULL;
END;
$$;
ROLLBACK;
