BEGIN;
SET LOCAL lock_timeout = '5s';

-- Keep the existing account IDs and foreign keys (campaigns, conversations, audit).
ALTER TYPE vault.credential_kind ADD VALUE IF NOT EXISTS 'zimbra';
ALTER TABLE app.gmail_accounts
  ADD COLUMN mail_provider text NOT NULL DEFAULT 'gmail' CHECK (mail_provider IN ('gmail','zimbra')),
  ADD COLUMN truly_status text NOT NULL DEFAULT 'unknown'
    CHECK (truly_status IN ('unknown','disconnected','connected','active','paused')),
  ADD COLUMN truly_declared_at timestamptz,
  ALTER COLUMN delivery_mode SET DEFAULT 'off',
  ADD CONSTRAINT primary_is_gmail CHECK (role <> 'primary' OR mail_provider = 'gmail');

-- An old subscription is not proof of a remote stop or a TrulyInbox connection.
-- The existing trigger records the transition and closes unstarted checks.
UPDATE app.gmail_accounts
SET delivery_mode='off',
    stop_pending=CASE WHEN delivery_mode='bobwork' THEN 'bobwork' ELSE stop_pending END,
    version=version+1
WHERE delivery_mode IN ('bobwork','email_spam_tester');

ALTER TABLE app.gmail_accounts
  ADD CONSTRAINT local_delivery_modes CHECK (delivery_mode IN ('off','trulyinbox')),
  ADD CONSTRAINT truly_tracking_scope CHECK (
    (delivery_mode='trulyinbox' AND role<>'test_inbox' AND deleted_at IS NULL)
    OR (delivery_mode='off' AND truly_status='unknown'));

UPDATE app.placement_services SET automatic_enabled=false WHERE automatic_enabled;
ALTER TABLE app.placement_services ADD CONSTRAINT no_automatic_placement CHECK (NOT automatic_enabled);
UPDATE app.placement_checks SET status='failed', error_code='placement_retired',
  smtp_state=CASE WHEN status='sending' AND smtp_state IS NULL THEN 'uncertain' ELSE smtp_state END,
  lease_token=NULL,lease_expires_at=NULL
WHERE status IN ('queued','allocating','sending','observing');

-- A credential can be rotated but never redirected to another provider.
CREATE FUNCTION app.check_mail_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,app AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.mail_provider<>NEW.mail_provider OR lower(OLD.email)<>lower(NEW.email)) THEN
    RAISE EXCEPTION 'immutable_mail_identity';
  END IF;
  IF NEW.credential_id IS NOT NULL AND NEW.deleted_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM vault.credentials c WHERE c.id=NEW.credential_id AND c.retired_at IS NULL
      AND CASE WHEN NEW.mail_provider='zimbra' THEN c.kind::text='zimbra'
               ELSE c.kind::text IN ('gmail_sender','gmail_primary','test_inbox') END
  ) THEN RAISE EXCEPTION 'invalid_mail_credential'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.check_mail_identity() FROM PUBLIC,prospection95_agent,prospection95_crm;
CREATE TRIGGER check_mail_identity BEFORE INSERT OR UPDATE OF mail_provider,credential_id,email
  ON app.gmail_accounts FOR EACH ROW EXECUTE FUNCTION app.check_mail_identity();

INSERT INTO app.schema_migrations(version) VALUES('055_mail_accounts');
COMMIT;
