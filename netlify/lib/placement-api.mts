import { z } from "zod";
import type { AdminIdentity } from "./auth.mts";
import { auditEvent } from "./audit.mts";
import { sqlOne } from "./db.mts";
import { envFlag } from "./env.mts";
import { HttpError, json, parseJson } from "./http.mts";
import { placementWake } from "./placement-wake.mts";

const serviceCode = z.enum(["email_spam_tester", "inbox_check"]);
const requestSchema = z.object({
  accountId: z.uuid(),
  service: serviceCode,
  requestKey: z.uuid(),
  publicResultsAccepted: z.boolean().default(false),
});

const conflicts: Record<string, string> = {
  placement_cooldown: "Un test est déjà en cours ou a démarré dans les dernières 24 heures pour cette adresse.",
  placement_sender_not_available: "Ce compte expéditeur est indisponible.",
  placement_sending_disabled: "Les envois sont arrêtés dans Prospection 95.",
  placement_public_consent_required: "Ce fournisseur exige d’accepter la publication des métadonnées du test.",
  placement_service_not_available: "Ce fournisseur n’est pas disponible.",
  placement_idempotency_conflict: "Cette demande correspond à un autre test.",
  placement_account_cadence_disabled: "Les tests récurrents sont suspendus pour ce compte.",
};

export async function placementDashboard(request: Request): Promise<Response> {
  const period = Number(new URL(request.url).searchParams.get("days") ?? 30);
  if (![7, 30, 90, 180].includes(period)) throw new HttpError(400, "invalid_placement_period", "Choisis une période de 7, 30, 90 ou 180 jours.");
  const data = await sqlOne<{
    services: unknown[];
    summary: unknown[];
    tests: unknown[];
    cadence: unknown[];
    readings: unknown[];
    kernelReports: unknown[];
    changes: unknown[];
  }>(`select
    (select coalesce(jsonb_agg(to_jsonb(s) order by priority),'[]') from agent_api.placement_services s) as services,
    (select coalesce(jsonb_agg(to_jsonb(r) order by account_id,service,mailbox_provider nulls first),'[]')
      from agent_api.placement_summary(clock_timestamp()-make_interval(days=>$1),clock_timestamp()) r) as summary,
    (select coalesce(jsonb_agg(to_jsonb(c) order by requested_at desc,id desc),'[]') from
      (select t.*,r.classified,r.spam from agent_api.placement_checks t
       left join lateral (select count(*) filter(where outcome in ('inbox','spam','other')) as classified,
         count(*) filter(where outcome='spam') as spam from agent_api.placement_observations where check_id=t.id) r on true
       where coalesce(t.started_at,t.requested_at)>=now()-make_interval(days=>$1)) c) as tests,
    (select coalesce(jsonb_agg(to_jsonb(r) order by day desc,source),'[]') from app.truly_daily r
       where day>=(now() at time zone 'UTC')::date-$1::int) as readings,
    (select coalesce(jsonb_agg(to_jsonb(k) order by k.at desc),'[]') from (
       select id,account_id,coalesce(observed_at,requested_at) as at,state,period,metrics,
         case when run_id is null then 'manual' else 'kernel' end as source
       from app.truly_kernel_reports where requested_at>=now()-make_interval(days=>$1)) k) as "kernelReports",
    (select coalesce(jsonb_agg(to_jsonb(h) order by changed_at desc),'[]') from app.delivery_mode_history h
       where changed_at>=now()-make_interval(days=>$1)) as changes,
    (select coalesce(jsonb_agg(to_jsonb(c) order by account_id),'[]') from agent_api.placement_cadence c) as cadence`, [period]);
  return json({ ...data, enabled: envFlag("PLACEMENT_DIAGNOSTICS_ENABLED", true) });
}

export async function requestPlacement(request: Request, identity: AdminIdentity, requestId: string): Promise<Response> {
  if (!envFlag("PLACEMENT_DIAGNOSTICS_ENABLED", true)) throw new HttpError(423, "placement_disabled", "Les tests de placement sont désactivés.");
  const value = await parseJson(request, requestSchema);
  let row: { id: string } | null;
  try {
    row = await sqlOne<{ id: string }>(
      "select app.request_placement_check($1,$2,null,$3,null,$4,$5) as id",
      [value.accountId, value.service, `owner-placement:${value.requestKey}`, identity.subject, value.publicResultsAccepted],
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (conflicts[code]) throw new HttpError(409, code, conflicts[code]);
    throw error;
  }
  if (!row) throw new Error("placement_request_missing");
  await placementWake.wake();
  await auditEvent({ actor: identity.email, requestId, action: "placement_requested",
    entityType: "placement_check", entityId: row.id, metadata: { service: value.service, publicResultsAccepted: value.publicResultsAccepted } });
  return json(row, 202);
}

export async function setPlacementAutomation(request: Request, service: string, identity: AdminIdentity, requestId: string): Promise<Response> {
  const code = serviceCode.parse(service);
  const value = await parseJson(request, z.object({ enabled: z.boolean(), publicResultsAccepted: z.boolean().default(false) }));
  if (code === "email_spam_tester" && value.enabled && !value.publicResultsAccepted) {
    throw new HttpError(409, "placement_public_consent_required", conflicts.placement_public_consent_required);
  }
  const row = await sqlOne(`with updated as (
      update app.placement_services set automatic_enabled=$2 where code=$1 returning code,automatic_enabled
    ), cancelled as (
      update app.placement_checks c set status='failed',error_code='placement_automation_disabled'
      from updated s where c.service=s.code and not s.automatic_enabled and c.agent_run_id is not null and c.status='queued'
    ) select * from updated`, [code, value.enabled]);
  await placementWake.wake();
  await auditEvent({ actor: identity.email, requestId, action: "placement_automation_changed",
    entityType: "placement_service", entityId: code, metadata: value });
  return json(row);
}

export async function setPlacementTarget(request: Request, service: string, accountId: string, identity: AdminIdentity, requestId: string): Promise<Response> {
  if (service !== "email_spam_tester") throw new HttpError(404, "placement_cadence_unavailable", "Ce service ne propose pas de fréquence par compte.");
  const { target } = await parseJson(request, z.object({ target: z.number().int().min(0).max(7).nullable() }));
  try {
    await sqlOne("select app.set_placement_target($1,$2,$3::smallint,$4,$5)", [accountId, service, target, identity.email, requestId]);
  } catch (error) {
    if (error instanceof Error && error.message === "placement_sender_not_available") {
      throw new HttpError(409, error.message, conflicts[error.message]);
    }
    throw error;
  }
  await placementWake.wake();
  return json({ accountId, service, target });
}
