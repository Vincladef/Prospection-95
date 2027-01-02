BEGIN;
SET LOCAL lock_timeout='5s';
CREATE FUNCTION app.claim_truly_spam_trend()
RETURNS TABLE(ticket uuid,profile_id text,email text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  WITH eligible AS MATERIALIZED (
    SELECT a.id,a.kernel_binding,a.kernel_profile_id,a.email
    FROM app.gmail_accounts a
    WHERE a.delivery_mode='trulyinbox' AND a.truly_credential_id IS NULL
      AND a.role<>'test_inbox' AND a.deleted_at IS NULL AND a.kernel_profile_id IS NOT NULL
      AND a.kernel_binding IS NOT NULL AND a.kernel_until >= (now() AT TIME ZONE 'Europe/Paris')::date
      AND now() >= timestamptz '2027-01-02 16:40:00+00'
      AND now() < timestamptz '2027-01-02 16:50:00+00'
    ORDER BY a.id
    FOR UPDATE OF a SKIP LOCKED
  ), created AS (
    INSERT INTO app.truly_tab_trials(account_id,binding,trial_slot)
    SELECT id,kernel_binding,timestamptz '2027-01-02 16:40:00+00' FROM eligible
    ON CONFLICT DO NOTHING
    RETURNING app.truly_tab_trials.ticket,account_id
  )
  SELECT c.ticket,d.kernel_profile_id,d.email FROM created c JOIN eligible d ON d.id=c.account_id
$$;


REVOKE ALL ON FUNCTION app.claim_truly_spam_trend() FROM PUBLIC,prospection95_agent,prospection95_crm;
GRANT EXECUTE ON FUNCTION app.claim_truly_spam_trend() TO prospection95_app;
INSERT INTO app.schema_migrations(version) VALUES('063_truly_analytics_trend_trial') ON CONFLICT DO NOTHING;
COMMIT;
