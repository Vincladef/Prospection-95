BEGIN;

-- Allow technical Email Spam Tester checks outside the sales schedule at claim and SMTP.
-- The sender guard still applies account eligibility, pauses and the global stop.
CREATE OR REPLACE FUNCTION app.claim_placement_check(p_services text[],p_allow_send boolean)
RETURNS TABLE(id uuid,service text,status text,email text,credential_id uuid,lease_token uuid,report_token text,
  expires_at timestamptz,send_deadline timestamptz,smtp_at timestamptz,poll_attempts integer,public_results_accepted boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE chosen app.placement_checks; service_row app.placement_services; today timestamptz;
BEGIN
  today:=date_trunc('day',clock_timestamp(),'UTC');
  UPDATE app.placement_checks c SET status='creation_unknown',error_code='placement_allocation_interrupted',
    lease_token=NULL,lease_expires_at=NULL
  WHERE c.status='allocating' AND c.lease_expires_at<clock_timestamp();
  UPDATE app.placement_checks c SET status='observing',smtp_state='uncertain',smtp_at=clock_timestamp(),
    error_code='placement_smtp_interrupted',next_action_at=clock_timestamp(),lease_token=NULL,lease_expires_at=NULL
  WHERE c.status='sending' AND c.lease_expires_at<clock_timestamp();

  SELECT c.* INTO chosen FROM app.placement_checks c JOIN app.placement_services s ON s.code=c.service
  WHERE c.status='observing' AND c.service=ANY(p_services) AND c.next_action_at<=clock_timestamp()
    AND (c.lease_expires_at IS NULL OR c.lease_expires_at<clock_timestamp())
    AND (s.read_blocked_until IS NULL OR s.read_blocked_until<=clock_timestamp() OR c.expires_at<=clock_timestamp())
  ORDER BY c.next_action_at,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED;

  IF NOT FOUND THEN
    IF NOT p_allow_send THEN RETURN; END IF;
    SELECT c.* INTO chosen FROM app.placement_checks c JOIN app.placement_services s ON s.code=c.service
    WHERE c.status='queued' AND c.service=ANY(p_services) AND c.next_action_at<=clock_timestamp()
      AND (c.agent_run_id IS NULL OR s.automatic_enabled)
      AND (s.create_blocked_until IS NULL OR s.create_blocked_until<=clock_timestamp())
      AND app.placement_sender_ready(c.account_id, c.agent_run_id IS NULL OR c.service='email_spam_tester')
    ORDER BY c.next_action_at,s.priority,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT * INTO service_row FROM app.placement_services s WHERE s.code=chosen.service FOR UPDATE;
    IF service_row.create_blocked_until>clock_timestamp() THEN RETURN; END IF;
    IF (SELECT count(*) FROM app.placement_checks c
      WHERE c.service=chosen.service AND c.started_at>=today AND c.status<>'queued')>=service_row.daily_test_budget THEN
      UPDATE app.placement_services s SET create_blocked_until=today+interval '1 day' WHERE s.code=chosen.service;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY UPDATE app.placement_checks c SET
    status=CASE WHEN c.status='queued' THEN 'allocating' ELSE c.status END,
    started_at=CASE WHEN c.status='queued' THEN clock_timestamp() ELSE c.started_at END,
    lease_token=gen_random_uuid(),lease_expires_at=clock_timestamp()+interval '5 minutes'
  FROM app.gmail_accounts a WHERE c.id=chosen.id AND a.id=c.account_id
  RETURNING c.id,c.service,c.status,a.email,a.credential_id,c.lease_token,c.report_token,
    c.expires_at,c.send_deadline,c.smtp_at,c.poll_attempts,c.public_results_accepted;
END;
$$;

CREATE OR REPLACE FUNCTION app.placement_send_ready(p_check uuid,p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT EXISTS(SELECT 1 FROM app.placement_checks c JOIN app.placement_services s ON s.code=c.service
    WHERE c.id=p_check AND c.status='sending' AND c.lease_token=p_lease AND c.lease_expires_at>clock_timestamp()
      AND c.send_deadline>clock_timestamp() AND (c.agent_run_id IS NULL OR s.automatic_enabled)
      AND (NOT s.publishes_results OR c.public_results_accepted)
      AND app.placement_sender_ready(c.account_id, c.agent_run_id IS NULL OR c.service='email_spam_tester'));
$$;

INSERT INTO app.schema_migrations(version) VALUES('051_daily_placement_schedule') ON CONFLICT(version) DO NOTHING;
COMMIT;
