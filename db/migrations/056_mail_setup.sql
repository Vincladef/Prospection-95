BEGIN;
SET LOCAL lock_timeout = '5s';

-- The owner confirmed the BobWork stop. The existing trigger records the
-- resolution without changing the historical entries or declaring TrulyInbox active.
UPDATE app.gmail_accounts SET stop_pending=NULL, version=version+1
WHERE stop_pending='bobwork';

ALTER TABLE app.gmail_accounts
  ADD CONSTRAINT no_pending_warmup_stop CHECK (stop_pending IS NULL),
  ADD CONSTRAINT supported_mail_roles CHECK (deleted_at IS NOT NULL OR role IN ('sender','primary'));

-- Keep the historical foreign keys and agent function signature intact.
ALTER TABLE app.test_inboxes ALTER COLUMN enabled SET DEFAULT false,
  ADD CONSTRAINT retired_test_inboxes CHECK (NOT enabled);
ALTER TABLE app.diagnostic_requests ADD CONSTRAINT no_test_inbox_destination CHECK (test_inbox_id IS NULL);

-- Reject a legacy receiver credential even if attached to an ordinary sender.
CREATE OR REPLACE FUNCTION app.check_mail_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,app AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.mail_provider<>NEW.mail_provider OR lower(OLD.email)<>lower(NEW.email)) THEN
    RAISE EXCEPTION 'immutable_mail_identity';
  END IF;
  IF NEW.credential_id IS NOT NULL AND NEW.deleted_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM vault.credentials c WHERE c.id=NEW.credential_id AND c.retired_at IS NULL
      AND CASE WHEN NEW.mail_provider='zimbra' THEN c.kind::text='zimbra'
               ELSE c.kind::text IN ('gmail_sender','gmail_primary') END
  ) THEN RAISE EXCEPTION 'invalid_mail_credential'; END IF;
  RETURN NEW;
END;
$$;

INSERT INTO app.schema_migrations(version) VALUES('056_mail_setup');
COMMIT;
