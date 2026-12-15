BEGIN;
SET LOCAL lock_timeout='5s';

-- Support the stable Kernel profile name as well as an existing opaque ID.
ALTER TABLE app.gmail_accounts
  DROP CONSTRAINT gmail_accounts_kernel_profile_id_check,
  ADD CONSTRAINT gmail_accounts_kernel_profile_id_check CHECK (
    (kernel_profile_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$'
      OR kernel_profile_id ~ '^[a-z0-9._-]+_at_[a-z0-9.-]+$' AND length(kernel_profile_id)<=255)
    AND kernel_profile_id !~* '^(ti_(ws|pk)_|sk_|sk-|kernel_api_|krl_)');

-- Daily observation in Paris. Never overlap a still usable ticket across midnight.
CREATE OR REPLACE VIEW agent_api.truly_kernel_due WITH (security_barrier=true) AS
 SELECT a.id AS account_id
 FROM app.gmail_accounts a
 LEFT JOIN LATERAL (
   SELECT r.state,r.requested_at FROM app.truly_kernel_reports r
   WHERE r.account_id=a.id AND r.binding=a.kernel_binding AND r.run_id IS NOT NULL
   ORDER BY r.requested_at DESC LIMIT 1
 ) last ON true
 WHERE a.delivery_mode='trulyinbox' AND a.truly_credential_id IS NULL
   AND a.kernel_profile_id IS NOT NULL AND a.kernel_until>=(now() AT TIME ZONE 'Europe/Paris')::date
   AND a.deleted_at IS NULL
   AND (last.state IS NULL OR (last.state NOT IN ('expired','wrong_account','restricted','plugin_missing')
     AND (last.state<>'pending' OR last.requested_at<now()-interval '2 hours')
     AND (last.requested_at AT TIME ZONE 'Europe/Paris')::date < (now() AT TIME ZONE 'Europe/Paris')::date));

-- Only the last attempt on the current binding. Never expose a profile or session here.
CREATE VIEW agent_api.truly_tracking WITH (security_barrier=true) AS
 SELECT a.id AS account_id,a.email,a.mail_provider,a.truly_status,a.truly_declared_at,
   CASE WHEN a.kernel_until IS NULL THEN 'manual'
        WHEN a.kernel_until<(now() AT TIME ZONE 'Europe/Paris')::date THEN 'authorization_expired'
        WHEN last.state IN ('expired','wrong_account','restricted','plugin_missing') THEN 'blocked'
        ELSE 'scheduled' END AS collection,
   last.state AS last_state,last.requested_at AS last_attempt_at
 FROM app.gmail_accounts a
 LEFT JOIN LATERAL (
   SELECT r.state,r.requested_at FROM app.truly_kernel_reports r
   WHERE r.account_id=a.id AND r.binding=a.kernel_binding AND r.run_id IS NOT NULL
   ORDER BY r.requested_at DESC LIMIT 1
 ) last ON true
 WHERE a.delivery_mode='trulyinbox' AND a.deleted_at IS NULL;

-- Keep rolling dashboard reports distinct from closed UTC days.
CREATE VIEW agent_api.truly_observations WITH (security_barrier=true) AS
 SELECT r.account_id,r.observed_at,CASE WHEN r.run_id IS NULL THEN 'manual' ELSE 'kernel' END AS source,
        r.period,NULL::date AS day,r.metrics
 FROM app.truly_kernel_reports r JOIN agent_api.truly_tracking t USING(account_id)
 WHERE r.state='observed'
 UNION ALL
 SELECT d.account_id,d.observed_at,d.source,'day',d.day,
   jsonb_strip_nulls(jsonb_build_object('sent',d.sent,'spam',d.spam,'delivered',d.delivered,'bounced',d.bounced))
 FROM app.truly_daily d JOIN agent_api.truly_tracking t USING(account_id)
 WHERE d.day<(now() AT TIME ZONE 'UTC')::date AND (d.source='api' OR NOT EXISTS (
   SELECT FROM app.truly_daily other WHERE other.account_id=d.account_id AND other.day=d.day AND other.source='api'));

-- The agent cannot execute app.is_excluded directly. Apply its exact predicate
-- inside the protected view using the already canonical generated address.
CREATE OR REPLACE VIEW agent_api.eligible_prospects WITH (security_barrier=true) AS
 SELECT cp.campaign_id,p.id AS prospect_id,p.full_name,p.job_title,p.normalized_email AS email,
   p.website_url,p.source_label,p.source_url,p.source_evidence,p.qualification_score,p.qualification_reason,
   cp.state,cp.assigned_sender_account_id,cp.created_at
 FROM app.campaign_prospects cp
 JOIN app.campaigns c ON c.id=cp.campaign_id
 JOIN app.prospects p ON p.id=cp.prospect_id
 WHERE c.status IN ('active','existing_only') AND NOT c.imported_disabled
   AND p.deleted_at IS NULL AND p.qualification_state='qualified' AND p.contact_state='never_contacted'
   AND p.normalized_email IS NOT NULL AND cp.state IN ('candidate','reserved')
   AND NOT EXISTS (SELECT FROM app.exclusions e WHERE e.revoked_at IS NULL AND (
     (e.match_type='email' AND e.normalized_value=p.normalized_email) OR
     (e.match_type='domain' AND e.normalized_value=split_part(p.normalized_email,'@',2))))
   AND NOT EXISTS (SELECT FROM app.contact_history h WHERE h.normalized_email=p.normalized_email);

-- Commercial runs can stay under the agent role for the whole transaction.
CREATE VIEW agent_api.daily_sourcing WITH (security_barrier=true) AS
 SELECT c.campaign_id,c.name,c.daily_new_contact_goal,
   count(DISTINCT cp.prospect_id)::int AS added_today
 FROM agent_api.campaign_parameters c
 LEFT JOIN app.campaign_prospects cp ON cp.campaign_id=c.campaign_id
   AND cp.state NOT IN ('rejected','excluded')
   AND cp.created_at >= (date_trunc('day',now() AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'Europe/Paris')
   AND cp.created_at < ((date_trunc('day',now() AT TIME ZONE 'Europe/Paris')+interval '1 day') AT TIME ZONE 'Europe/Paris')
 WHERE c.status='active'
 GROUP BY c.campaign_id,c.name,c.daily_new_contact_goal;

REVOKE ALL ON agent_api.truly_tracking,agent_api.truly_observations,agent_api.daily_sourcing
 FROM PUBLIC,prospection95_crm,prospection95_agent;
GRANT SELECT ON agent_api.truly_tracking,agent_api.truly_observations,agent_api.daily_sourcing TO prospection95_agent;
INSERT INTO app.schema_migrations(version) VALUES('057_agent_reporting');
COMMIT;
