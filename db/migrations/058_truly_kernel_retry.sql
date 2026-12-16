BEGIN;
SET LOCAL lock_timeout='5s';

-- Recoverable failures are retryable in a new run without reopening active tickets
-- or access failures. Keep one reservation per account and run.
CREATE OR REPLACE VIEW agent_api.truly_kernel_due WITH (security_barrier=true) AS
 SELECT a.id AS account_id
 FROM app.gmail_accounts a
 LEFT JOIN LATERAL (
   SELECT r.state,r.requested_at FROM app.truly_kernel_reports r
   WHERE r.account_id=a.id AND r.binding=a.kernel_binding AND r.run_id IS NOT NULL
   ORDER BY r.requested_at DESC,r.id DESC LIMIT 1
 ) last ON true
 WHERE a.delivery_mode='trulyinbox' AND a.truly_credential_id IS NULL
   AND a.kernel_profile_id IS NOT NULL AND a.kernel_until>=(now() AT TIME ZONE 'Europe/Paris')::date
   AND a.deleted_at IS NULL
   AND (last.state IS NULL OR (last.state NOT IN ('expired','wrong_account','restricted','plugin_missing')
     AND (last.state<>'pending' OR last.requested_at<now()-interval '2 hours')
     AND (last.state IN ('no_data','unavailable')
       OR (last.requested_at AT TIME ZONE 'Europe/Paris')::date < (now() AT TIME ZONE 'Europe/Paris')::date)));

INSERT INTO app.schema_migrations(version) VALUES('058_truly_kernel_retry') ON CONFLICT DO NOTHING;
COMMIT;
