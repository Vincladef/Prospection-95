-- Vérifications non destructives à lancer après toutes les migrations.
-- Chaque ligne doit retourner true ou la valeur documentée.

SELECT position('''ambiguous'',''negative''' IN pg_get_functiondef('app.reply_source_is_current(uuid)'::regprocedure))>0
 AND position('NOT app.is_excluded' IN pg_get_functiondef('app.reply_source_is_current(uuid)'::regprocedure))>0
 AND position('manual.technical_confirmation' IN pg_get_functiondef('app.reply_source_is_current(uuid)'::regprocedure))>0
 AS simple_refusal_acknowledgement_is_guarded;

SELECT to_regclass('app.mailbox_threads') IS NOT NULL
 AND has_table_privilege('prospection95_app','app.mailbox_threads','UPDATE')
 AND NOT has_table_privilege('prospection95_agent','app.mailbox_threads','SELECT')
 AND NOT has_function_privilege('prospection95_crm','app.mailbox_queue_reply(uuid,bigint,uuid,text)','EXECUTE')
 AND position('mailbox_reply_is_current' IN pg_get_functiondef('app.outbox_commit_is_ready(uuid,uuid)'::regprocedure))>0
 AS unified_mailbox_is_guarded;

SELECT to_regprocedure('app.reply_source_is_first_exchange(uuid)') IS NOT NULL
  AND to_regprocedure('app.reply_attachment_context(uuid,uuid)') IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM app.campaigns WHERE reply_instructions<>'')
  AND position('reply_auto_scope' IN pg_get_functiondef('app.reply_job_is_ready(uuid)'::regprocedure))>0
  AS reply_scope_and_unified_instructions_available;

SELECT EXISTS(SELECT 1 FROM pg_enum WHERE enumtypid='app.campaign_status'::regtype AND enumlabel='existing_only')
  AND position('existing_only' IN pg_get_functiondef('app.schedule_due_messages(integer)'::regprocedure)) > 0
  AND position('existing_only' IN pg_get_functiondef('app.lease_outbox_jobs(text,integer,integer)'::regprocedure)) > 0
  AND position('existing_only' IN pg_get_functiondef('agent_api.claim_prospect_iteration(uuid,uuid,uuid,uuid,text)'::regprocedure)) > 0
  AND position('existing_only' IN pg_get_functiondef('agent_api.register_prospect(uuid,text,text,text,text,text,text,text,jsonb,numeric,text,uuid,text)'::regprocedure)) = 0
  AS existing_only_keeps_workflow_without_registration;

SELECT to_regnamespace('app') IS NOT NULL
   AND to_regnamespace('vault') IS NOT NULL
   AND to_regnamespace('agent_api') IS NOT NULL
   AND to_regnamespace('audit') IS NOT NULL AS all_schemas_exist;

SELECT count(*) = 59 AS all_migrations_registered
FROM app.schema_migrations
WHERE version IN (
  '001_foundation',
  '002_messaging',
  '003_experiments_deliverability_imports',
  '004_agent_contract',
  '005_permissions',
  '006_agent_operations',
  '007_sequence_scheduler',
  '008_sent_mail_reconciliation',
  '009_campaign_sender_contract',
  '010_signed_interaction_tracking_and_v53_verifiers',
  '011_v53_tracking_defaults',
  '012_product_flexibility_and_attachments',
  '013_application_role_new_resources',
  '014_sequence_progression_and_diagnostics',
  '015_crm_plugin_contract',
  '016_crm_campaign_update',
  '017_crm_campaign_ai_instructions',
  '018_campaign_iteration_workflow',
  '019_prospect_variant_iteration_workflow',
  '020_register_prospect_conflict_target',
  '021_targeted_reliability_fixes',
  '022_sequence_validation_and_send_distribution',
  '023_final_prospecting_cycle',
  '024_structured_campaign_editing',
  '025_extended_writing_iterations',
  '026_flexible_experiment_populations',
  '027_crm_pending_sequence_revisions',
  '028_crm_sequence_view_permissions',
  '029_crm_general_writing_instructions',
  '030_existing_only_campaign_status',
  '031_existing_only_campaign_workflow',
  '032_reply_iteration_workflow',
  '033_reply_dispatch_guards',
  '034_reply_campaign_settings',
  '035_live_sent_reply_safety',
  '036_reply_scope_and_unified_instructions',
  '037_gmail_bobwork_setup_confirmation',
  '038_deliverability_decisions',
  '039_reply_reliability',
  '040_sequence_safety_and_metrics',
  '041_initial_message_priority',
  '042_advanced_interactions',
  '043_reading_duration',
  '044_independent_interaction_analyses',
  '045_contextual_interactions',
  '046_automatic_interaction_analyses',
  '047_unified_mailbox',
  '048_polite_refusal_acknowledgement',
  '049_prospect_writing_recovery',
  '050_placement_checks',
  '051_daily_placement_schedule',
  '052_placement_account_cadence',
  '053_deliverability_modes',
  '054_truly_kernel',
  '055_mail_accounts',
  '056_mail_setup',
  '057_agent_reporting',
  '058_truly_kernel_retry',
  '059_truly_kernel_rest'
);

SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema='app' AND table_name='campaigns'
           AND column_name='writing_iteration_instructions'
       )
   AND has_function_privilege('prospection95_crm','crm_api.crm_campaign_create_v2(jsonb,text)','EXECUTE')
   AND has_function_privilege('prospection95_crm','crm_api.crm_campaign_update(uuid,bigint,jsonb)','EXECUTE')
   AND has_function_privilege('prospection95_crm','crm_api.crm_experiment_save(uuid,bigint,uuid,jsonb,text)','EXECUTE')
   AND has_table_privilege('prospection95_crm','crm_api.campaigns','SELECT')
   AND has_table_privilege('prospection95_crm','crm_api.experiments','SELECT')
   AND has_function_privilege('prospection95_runtime','agent_api.assign_prospect_variant_v2(uuid,uuid,uuid,uuid,text)','EXECUTE')
   AS structured_campaign_editor_is_available;

SELECT (
         SELECT pg_get_constraintdef(oid)
         FROM pg_constraint
         WHERE conrelid='app.campaigns'::regclass
           AND conname='campaigns_writing_iterations_check'
       ) LIKE '%<= 100%'
   AND pg_get_functiondef('app.effective_variant_sequence(uuid,uuid)'::regprocedure)
         ILIKE '%between 1 and 100%'
   AND pg_get_functiondef('crm_api.crm_campaign_create_v2(jsonb,text)'::regprocedure)
         ILIKE '%between 1 and 100%'
   AND pg_get_functiondef('crm_api.crm_campaign_update(uuid,bigint,jsonb)'::regprocedure)
         ILIKE '%between 1 and 100%'
   AS extended_writing_iterations_are_available;

SELECT NOT has_schema_privilege('prospection95_agent', 'vault', 'USAGE')
   AND NOT has_table_privilege('prospection95_agent', 'vault.credentials', 'SELECT')
   AND NOT has_table_privilege('prospection95_agent', 'app.outbox_jobs', 'UPDATE')
   AND NOT has_function_privilege(
     'prospection95_agent',
     'app.confirm_smtp_acceptance(uuid,uuid,text,timestamptz)',
     'EXECUTE'
   ) AS agent_cannot_reach_privileged_state;

SELECT has_table_privilege('prospection95_agent', 'agent_api.campaign_parameters', 'SELECT')
   AND has_table_privilege('prospection95_agent', 'agent_api.unanalyzed_responses', 'SELECT')
   AND has_function_privilege(
     'prospection95_agent',
     'agent_api.reserve_prospect(uuid,uuid,uuid,text)',
     'EXECUTE'
   )
   AND has_function_privilege(
     'prospection95_agent',
     'agent_api.register_prospect(uuid,text,text,text,text,text,text,text,jsonb,numeric,text,uuid,text)',
     'EXECUTE'
   ) AS agent_contract_is_available;

SELECT outbound_enabled IS NOT NULL AS outbound_authorization_is_explicit
FROM app.settings WHERE singleton;

SELECT to_regclass('app.instruction_attachments') IS NOT NULL
   AND to_regclass('app.bobwork_api_snapshots') IS NOT NULL
   AND has_table_privilege('prospection95_agent', 'agent_api.instruction_attachments', 'SELECT')
   AND has_table_privilege('prospection95_agent', 'agent_api.bobwork_latest_resources', 'SELECT')
   AND NOT has_table_privilege('prospection95_agent', 'app.instruction_attachments', 'SELECT')
   AS product_flexibility_contract_is_available;

SELECT has_table_privilege('prospection95_app', 'app.instruction_attachments', 'SELECT,INSERT,UPDATE,DELETE')
   AND has_table_privilege('prospection95_app', 'app.bobwork_api_snapshots', 'SELECT,INSERT,UPDATE,DELETE')
   AND has_sequence_privilege('prospection95_app', 'app.bobwork_api_snapshots_id_seq', 'USAGE,SELECT')
   AS application_role_can_use_product_flexibility_objects;

SELECT NOT EXISTS (
  SELECT 1
  FROM information_schema.columns
  WHERE table_schema = 'agent_api'
    AND column_name IN ('ciphertext','nonce','auth_tag','credential_id')
) AS agent_views_do_not_expose_vault_material;

SELECT count(*) = 20 AS v53_csv_columns_are_preserved
FROM information_schema.columns
WHERE table_schema = 'app'
  AND table_name = 'import_rows'
  AND column_name IN (
    'cible','prospect','site_internet','contact_ou_lien_envoi','statut',
    'date_heure_dernier_envoi','id_gmail','etape','objet_personnalise',
    'message_personnalise','r1_j3','r2_j7','r3_j7','r4_j14','r5_j14',
    'cle_contact','nb_meme_contact','dans_blacklist','deja_contacte',
    'controle_anti_doublon'
  );

SELECT NOT EXISTS (
  -- A live database may already have scheduled campaigns. Check the migration transaction.
  SELECT 1 FROM app.outbox_jobs j JOIN app.schema_migrations m ON j.xmin=m.xmin
  WHERE m.version IN ('055_mail_accounts','056_mail_setup','057_agent_reporting')
) AS migration_created_no_outbound_work;

SELECT NOT EXISTS (
  SELECT FROM app.gmail_accounts a LEFT JOIN vault.credentials c ON c.id=a.credential_id
  WHERE a.stop_pending IS NOT NULL OR (a.deleted_at IS NULL AND
    (a.role NOT IN ('sender','primary') OR c.kind::text='test_inbox'))
) AND NOT EXISTS (SELECT FROM app.test_inboxes WHERE enabled)
  AND NOT EXISTS (SELECT FROM app.diagnostic_requests WHERE test_inbox_id IS NOT NULL)
  AS retired_mail_setup_is_inactive;

SELECT to_regclass('app.tracking_events') IS NOT NULL
   AND has_table_privilege('prospection95_app', 'app.tracking_events', 'INSERT')
   AND NOT has_table_privilege('prospection95_agent', 'app.tracking_events', 'SELECT')
   AND EXISTS (
     SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'app' AND table_name = 'tracking_events'
       AND column_name = 'observation_count' AND is_nullable = 'NO'
   )
   AS signed_tracking_storage_is_private;

SELECT count(*) = 16
   AND bool_and(enabled)
   AS v53_deliverability_catalog_is_present
FROM app.deliverability_providers
WHERE coalesce((capabilities ->> 'builtIn')::boolean, false);

SELECT (
     SELECT column_default = 'true'
     FROM information_schema.columns
     WHERE table_schema = 'app' AND table_name = 'campaigns'
       AND column_name = 'tracking_opens_enabled'
   )
   AND (
     SELECT column_default = 'true'
     FROM information_schema.columns
     WHERE table_schema = 'app' AND table_name = 'campaigns'
       AND column_name = 'tracking_clicks_enabled'
   ) AS v53_tracking_defaults_are_enabled;

SELECT NOT has_table_privilege(
         'prospection95_agent', 'app.agent_prospect_registrations', 'SELECT'
       )
   AND has_function_privilege(
         'prospection95_agent',
         'agent_api.raise_incident(uuid,app.incident_severity,text,jsonb,timestamptz,boolean,uuid,text)',
         'EXECUTE'
       ) AS agent_extensions_are_limited;

SELECT to_regclass('app.campaign_iteration_states') IS NOT NULL
   AND to_regclass('app.campaign_iteration_runs') IS NOT NULL
   AND has_table_privilege('prospection95_app', 'app.campaign_iteration_states', 'SELECT')
   AND NOT has_table_privilege('prospection95_app', 'app.campaign_iteration_runs', 'UPDATE')
   AND NOT has_table_privilege('prospection95_agent', 'app.campaign_iteration_runs', 'SELECT')
   AND has_table_privilege('prospection95_agent', 'agent_api.pending_campaign_iterations', 'SELECT')
   AND has_table_privilege('prospection95_agent', 'agent_api.campaign_iteration_history', 'SELECT')
   AS campaign_iteration_storage_is_private;

SELECT NOT has_function_privilege(
         'prospection95_agent',
         'agent_api.claim_campaign_iteration(uuid,uuid,text)',
         'EXECUTE'
       )
   AND NOT has_function_privilege(
         'prospection95_agent',
         'agent_api.complete_campaign_iteration(uuid,uuid,jsonb,text)',
         'EXECUTE'
       )
   AND NOT has_function_privilege(
         'prospection95_agent',
         'agent_api.fail_campaign_iteration(uuid,uuid,text)',
         'EXECUTE'
       ) AS campaign_iteration_agent_contract_is_retired;

SELECT NOT EXISTS (SELECT 1 FROM agent_api.pending_campaign_iterations)
   AS campaign_level_iteration_queue_is_retired;

SELECT to_regclass('app.prospect_iteration_states') IS NOT NULL
   AND to_regclass('app.prospect_iteration_runs') IS NOT NULL
   AND has_table_privilege('prospection95_app', 'app.prospect_iteration_states', 'SELECT')
   AND NOT has_table_privilege('prospection95_app', 'app.prospect_iteration_runs', 'UPDATE')
   AND NOT has_table_privilege('prospection95_agent', 'app.prospect_iteration_runs', 'SELECT')
   AND has_table_privilege('prospection95_agent', 'agent_api.prospect_iteration_progress', 'SELECT')
   AND has_table_privilege('prospection95_agent', 'agent_api.prospect_iteration_history', 'SELECT')
   AS prospect_variant_iteration_storage_is_private;

SELECT has_function_privilege(
         'prospection95_runtime',
         'agent_api.assign_prospect_variant(uuid,uuid,uuid,text)',
         'EXECUTE'
       )
   AND has_function_privilege(
         'prospection95_runtime',
         'agent_api.claim_prospect_iteration(uuid,uuid,uuid,uuid,text)',
         'EXECUTE'
       )
   AND has_function_privilege(
         'prospection95_runtime',
         'agent_api.complete_prospect_iteration(uuid,uuid,jsonb,text)',
         'EXECUTE'
       )
   AND has_function_privilege(
         'prospection95_runtime',
         'agent_api.fail_prospect_iteration(uuid,uuid,text)',
         'EXECUTE'
       )
   AND has_function_privilege(
         'prospection95_runtime',
         'agent_api.propose_completed_sequence(uuid,uuid,uuid,text)',
         'EXECUTE'
       )
   AND NOT has_function_privilege(
         'prospection95_runtime',
         'agent_api.propose_sequence(uuid,uuid,uuid,text,jsonb,uuid,text)',
         'EXECUTE'
       )
   AND pg_has_role('prospection95_runtime', 'prospection95_agent', 'member')
   AS runtime_has_controlled_commercial_agent_contract;

SELECT position(
         'ON CONFLICT ON CONSTRAINT campaign_prospects_pkey'
         IN pg_get_functiondef(
           'agent_api.register_prospect(uuid,text,text,text,text,text,text,text,jsonb,numeric,text,uuid,text)'::regprocedure
         )
       ) > 0
   AND has_function_privilege(
         'prospection95_runtime',
         'agent_api.register_prospect(uuid,text,text,text,text,text,text,text,jsonb,numeric,text,uuid,text)',
         'EXECUTE'
       )
   AS prospect_registration_conflict_target_is_unambiguous;

SELECT to_regclass('app.campaign_prospects_one_active_campaign_uq') IS NOT NULL
   AND to_regclass('app.outbox_one_active_j0_per_prospect_uq') IS NOT NULL
   AS cross_campaign_j0_guards_are_installed;

SELECT attnotnull
   AND atttypid = 'text'::regtype
   AS writing_input_hash_is_persistent
FROM pg_attribute
WHERE attrelid = 'app.prospect_iteration_states'::regclass
  AND attname = 'writing_input_hash'
  AND NOT attisdropped;

SELECT has_table_privilege(
         'prospection95_agent',
         'agent_api.experiment_metrics',
         'SELECT'
       )
   AND has_table_privilege(
         'prospection95_app',
         'agent_api.experiment_metrics',
         'SELECT'
       )
   AS direct_experiment_metrics_are_available;

SELECT has_function_privilege(
         'prospection95_app',
         'app.next_account_send_at(uuid,timestamptz,text)',
         'EXECUTE'
       )
   AND NOT has_function_privilege(
         'prospection95_agent',
         'app.next_account_send_at(uuid,timestamptz,text)',
         'EXECUTE'
       )
   AND position(
         'app.next_account_send_at'
         IN pg_get_functiondef('app.schedule_due_messages(integer)'::regprocedure)
       ) > 0
   AS variable_send_distribution_is_active;

SELECT has_function_privilege('prospection95_runtime', 'agent_api.activate_experiment(uuid,uuid,text)', 'EXECUTE')
   AND has_function_privilege('prospection95_runtime', 'agent_api.advance_experiment(uuid,uuid,text)', 'EXECUTE')
   AND has_function_privilege('prospection95_runtime', 'agent_api.conclude_experiment(uuid,uuid,text,text,uuid,text)', 'EXECUTE')
   AND NOT has_function_privilege('prospection95_agent', 'app.select_campaign_sender(uuid,uuid,uuid)', 'EXECUTE')
   AND has_function_privilege('prospection95_app', 'app.select_campaign_sender(uuid,uuid,uuid)', 'EXECUTE')
   AS autonomous_experiment_and_sender_contract_is_available;

SELECT has_function_privilege(
         'prospection95_runtime',
         'agent_api.assign_prospect_variant_v2(uuid,uuid,uuid,uuid,text)',
         'EXECUTE'
       )
   AND pg_get_functiondef(
         'agent_api.assign_prospect_variant_v2(uuid,uuid,uuid,uuid,text)'::regprocedure
       ) NOT ILIKE '%requested_variant_not_allowed_for_random_test%'
   AND pg_get_functiondef(
         'agent_api.assign_prospect_variant_v2(uuid,uuid,uuid,uuid,text)'::regprocedure
       ) ILIKE '%selectionMode%'
   AS experiment_population_metadata_is_non_blocking;

SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'app' AND table_name = 'experiments'
            AND column_name = 'winner_variant_id'
       )
   AND position('permanentBounce' IN pg_get_functiondef('app.stop_followups_on_inbound()'::regprocedure)) > 0
   AND position('permanent_bounce' IN pg_get_functiondef('app.stop_followups_on_inbound()'::regprocedure)) > 0
   AS permanent_bounce_and_experiment_winner_are_persistent;

SELECT to_regclass('app.experiments_one_open_per_campaign_uq') IS NOT NULL
   AND NOT EXISTS (
     SELECT campaign_id FROM app.experiments
      WHERE status IN ('recruiting','threshold_reached','awaiting_observations','mature')
      GROUP BY campaign_id HAVING count(*) > 1
   ) AS one_open_experiment_per_campaign_is_enforced;

SELECT has_table_privilege('prospection95_crm','crm_api.pending_sequences','SELECT')
   AND has_function_privilege('prospection95_crm','crm_api.crm_pending_sequence_revise(uuid,uuid,bigint,jsonb)','EXECUTE')
   AND has_function_privilege('prospection95_app','crm_api.crm_pending_sequence_revise(uuid,uuid,bigint,jsonb)','EXECUTE')
   AND NOT has_table_privilege('prospection95_crm','app.email_messages','UPDATE')
   AS individual_sequence_editor_is_available;

SET LOCAL ROLE prospection95_crm;
SELECT count(*) >= 0 AS crm_can_read_pending_sequences FROM crm_api.pending_sequences;
RESET ROLE;

SET LOCAL ROLE prospection95_crm;
SELECT count(*)=1 AS crm_can_read_writing_settings FROM crm_api.writing_settings;
RESET ROLE;
SELECT has_function_privilege('prospection95_crm','crm_api.crm_writing_instructions_update(bigint,text)','EXECUTE')
 AND NOT has_table_privilege('prospection95_crm','app.settings','UPDATE') AS crm_writing_access_is_limited;

SELECT to_regclass('agent_api.pending_reply_iterations') IS NOT NULL
 AND to_regprocedure('agent_api.claim_reply_iteration(uuid,uuid,text)') IS NOT NULL
 AND has_function_privilege('prospection95_agent','agent_api.complete_reply_iteration(uuid,uuid,text,text,text)','EXECUTE')
 AND NOT has_function_privilege('prospection95_agent','agent_api.propose_reply_draft(uuid,text,text,text)','EXECUTE')
 AND NOT has_table_privilege('prospection95_agent','app.reply_workflows','INSERT') AS reply_iteration_contract_is_guarded;

SELECT to_regclass('agent_api.account_volume_policy') IS NOT NULL AND
 has_function_privilege('prospection95_agent','agent_api.decide_account_volume(uuid,uuid,text,integer,numeric,text,jsonb,uuid,text)','EXECUTE') AND
 NOT has_table_privilege('prospection95_agent','app.deliverability_decisions','INSERT') AS deliverability_decisions_are_guarded;


SELECT position('mailbox_check_token' IN pg_get_functiondef('app.start_outbox_attempt(uuid,uuid)'::regprocedure))>0
 AND position('INSERT INTO app.imap_cursors' IN pg_get_functiondef('app.record_inbound_message(uuid,uuid,text,text,text[],text,text,text,text[],text,text,text[],text,text,text,bigint,bigint,numeric,timestamptz,jsonb)'::regprocedure))=0
 AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='app.outbox_jobs'::regclass AND tgname='sync_cancelled_outbox_message')
 AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='app' AND table_name='reply_draft_requests' AND column_name='lease_token')
 AS reply_reliability_guards_are_installed;

SELECT to_regprocedure('app.prospection_earliest_at(uuid)') IS NOT NULL
 AND position('metrics.contacted_prospects' IN pg_get_functiondef('agent_api.advance_experiment(uuid,uuid,text)'::regprocedure))>0
 AND position('sequence_delay_not_elapsed' IN pg_get_functiondef('app.start_outbox_attempt(uuid,uuid)'::regprocedure))>0 AS sequence_clock_and_unique_thresholds_available;

SELECT position('ORDER BY CASE WHEN m.step = ''J0'' THEN 0 ELSE 1 END' IN pg_get_functiondef('app.schedule_due_messages(integer)'::regprocedure))>0
 AND position('ORDER BY CASE WHEN j.job_kind=''prospection'' AND j.step=''J0'' THEN 0' IN pg_get_functiondef('app.lease_outbox_jobs(text,integer,integer)'::regprocedure))>0
 AS initial_messages_take_priority;

SELECT to_regclass('agent_api.interaction_metrics') IS NOT NULL
 AND to_regclass('agent_api.interaction_timeline') IS NOT NULL
 AND NOT has_table_privilege('prospection95_agent','app.interaction_buckets','SELECT')
 AND has_table_privilege('prospection95_agent','agent_api.interaction_metrics','SELECT')
 AS advanced_interactions_are_guarded;

SELECT to_regclass('agent_api.reading_metrics') IS NOT NULL
 AND has_table_privilege('prospection95_agent','agent_api.reading_metrics','SELECT')
 AND NOT has_table_privilege('prospection95_agent','app.reading_sessions','SELECT')
 AND NOT has_function_privilege('prospection95_agent','app.finish_reading_session(uuid,text,integer)','EXECUTE')
 AND NOT has_table_privilege('prospection95_app','app.reading_budget','UPDATE')
 AND has_function_privilege('prospection95_app','app.begin_reading_session(uuid,text)','EXECUTE')
 AS reading_duration_contract_is_guarded;

SELECT position('m.advanced_interactions_enabled' IN pg_get_functiondef('app.record_interaction_bucket(uuid,text,text)'::regprocedure))=0
 AND position('m.read_delay_enabled' IN pg_get_viewdef('app.message_engagement'::regclass,true))=0 AS interaction_analyses_are_automatic;

SELECT to_regclass('agent_api.open_context_metrics') IS NOT NULL
 AND has_table_privilege('prospection95_agent','agent_api.reading_context_metrics','SELECT')
 AND NOT has_table_privilege('prospection95_agent','app.open_contexts','SELECT')
 AND NOT has_function_privilege('prospection95_agent','app.begin_reading_session_v2(uuid,text,text,text,boolean)','EXECUTE') AS contextual_interactions_are_guarded;

SELECT to_regclass('agent_api.pending_prospect_writing') IS NOT NULL
 AND has_table_privilege('prospection95_agent','agent_api.pending_prospect_writing','SELECT')
 AND has_function_privilege('prospection95_agent','agent_api.validate_prospect_iteration_sequence(uuid,uuid,jsonb)','EXECUTE')
 AND NOT has_table_privilege('prospection95_agent','app.prospect_iteration_runs','UPDATE')
 AND NOT has_function_privilege('prospection95_agent','agent_api.propose_sequence(uuid,uuid,uuid,text,jsonb,uuid,text)','EXECUTE')
 AS writing_recovery_contract_is_guarded;

SELECT has_table_privilege('prospection95_agent','agent_api.placement_cadence','SELECT')
   AND has_function_privilege('prospection95_agent','agent_api.adjust_placement_target(uuid,smallint,timestamptz,text,uuid)','EXECUTE')
   AND NOT has_table_privilege('prospection95_agent','app.placement_account_policies','SELECT')
   AND NOT has_function_privilege('prospection95_agent','app.plan_placement_day(timestamptz)','EXECUTE')
   AND has_function_privilege('prospection95_app','app.placement_next_wake(timestamptz,boolean)','EXECUTE')
   AS placement_cadence_contract_is_guarded;

SELECT EXISTS(SELECT 1 FROM app.schema_migrations WHERE version='053_deliverability_modes')
 AND NOT has_table_privilege('prospection95_agent','app.truly_daily','SELECT')
 AND NOT has_table_privilege('prospection95_agent','app.delivery_mode_history','SELECT')
 AND NOT EXISTS(SELECT 1 FROM agent_api.placement_cadence c JOIN app.gmail_accounts a
   ON a.id=c.account_id WHERE a.delivery_mode<>'email_spam_tester')
 AS delivery_modes_guarded;

SELECT NOT has_table_privilege('prospection95_agent','app.truly_kernel_reports','SELECT')
   AND has_table_privilege('prospection95_agent','agent_api.truly_kernel_due','SELECT')
   AND NOT has_function_privilege('prospection95_crm','agent_api.claim_truly_kernel(uuid,uuid)','EXECUTE')
   AND has_function_privilege('prospection95_agent','agent_api.record_truly_kernel(uuid,uuid,text,text,jsonb)','EXECUTE')
   AS truly_kernel_scope_guarded;

SELECT NOT EXISTS(SELECT 1 FROM app.gmail_accounts WHERE delivery_mode NOT IN ('off','trulyinbox')
  OR mail_provider NOT IN ('gmail','zimbra'))
  AND NOT EXISTS(SELECT 1 FROM app.placement_services WHERE automatic_enabled)
  AND NOT EXISTS(SELECT 1 FROM app.placement_checks WHERE status IN ('queued','allocating','sending','observing'))
  AND NOT has_table_privilege('prospection95_agent','app.gmail_accounts','SELECT')
  AND NOT has_table_privilege('prospection95_crm','app.truly_daily','INSERT')
  AS mail_transition_guarded;

SELECT bool_and(has_table_privilege('prospection95_agent',v,'SELECT')
  AND NOT has_table_privilege('prospection95_agent',v,'INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('prospection95_crm',v,'SELECT'))
  AND NOT has_table_privilege('prospection95_agent','app.campaign_prospects','SELECT')
  AND NOT EXISTS(SELECT FROM information_schema.columns WHERE table_schema='agent_api'
    AND table_name IN ('truly_tracking','truly_observations') AND column_name IN ('binding','kernel_profile_id','credential_id'))
  AS scheduled_reporting_is_scoped
FROM unnest(ARRAY['agent_api.truly_tracking','agent_api.truly_observations','agent_api.daily_sourcing']) AS views(v);

SELECT to_regclass('agent_api.truly_rest_coverage') IS NOT NULL
 AND has_function_privilege('prospection95_app','app.claim_truly_rest()','EXECUTE')
 AND NOT has_function_privilege('prospection95_agent','app.claim_truly_rest()','EXECUTE')
 AND NOT has_table_privilege('prospection95_agent','app.truly_kernel_reports','SELECT')
 AS truly_rest_uses_restricted_runtime;
