import { z } from "zod";
import { periods, metricLabels } from "../../src/lib/truly.ts";
import { sqlOne } from "./db.mts";
import { HttpError, json, parseJson } from "./http.mts";
import { bobworkHistory } from "./bobwork-history.mts";

const manualSchema = z.object({
  period: z.enum(Object.keys(periods) as [keyof typeof periods, ...(keyof typeof periods)[]]),
  metrics: z.record(z.string(), z.number().min(0).max(1000000)),
  id: z.uuid(),
});
export async function addTrulyReport(request: Request, accountId: string) {
  const { metrics, period, id } = await parseJson(request, manualSchema);
  if (
    !Object.keys(metrics).length ||
    Object.entries(metrics).some(
      ([name, n]) =>
        !Object.hasOwn(metricLabels, name) ||
        (name.endsWith("_pct") || name === "health" ? n > 100 : !Number.isInteger(n) || n > metrics.sent),
    )
  )
    throw new HttpError(
      422,
      "invalid_report",
      "Vérifie les volumes et les pourcentages. Laisse les valeurs absentes vides.",
    );
  const row = await sqlOne(
    `insert into app.truly_kernel_reports(id,account_id,binding,state,period,metrics,observed_at)
    select $1,id,id,'observed',$3,$4::jsonb,clock_timestamp() from app.gmail_accounts
    where id=$2 and delivery_mode='trulyinbox' and deleted_at is null and role<>'test_inbox'
    on conflict(id) do nothing returning id`,
    [id, accountId, period, JSON.stringify(metrics)],
  );
  if (!row) {
    // An identical retry is safe. A reused ID with different data is a conflict.
    const replay = await sqlOne(
      `select id from app.truly_kernel_reports where id=$1 and account_id=$2 and binding=$2
         and run_id is null and period=$3 and metrics=$4::jsonb`,
      [id, accountId, period, JSON.stringify(metrics)],
    );
    if (!replay)
      throw new HttpError(
        409,
        "report_conflict",
        "Vérifie le suivi de cette boîte et les relevés déjà enregistrés.",
      );
  }
  return json({ saved: true });
}

export async function addTrulyReading(request: Request, accountId: string) {
  const value = await parseJson(
    request,
    z.object({
      date: z.iso.date(),
      sent: z.number().int().min(0).max(1000000),
      spam: z.number().int().nonnegative(),
      delivered: z.number().int().nonnegative().nullable().default(null),
      bounced: z.number().int().nonnegative().nullable().default(null),
      replace: z.boolean().default(false),
    }),
  );
  if (
    Math.max(value.spam, value.bounced ?? 0, value.delivered ?? 0) > value.sent ||
    value.date >= new Date().toISOString().slice(0, 10)
  )
    throw new HttpError(422, "invalid_day", "Vérifie les volumes et sélectionne une journée UTC terminée.");
  const row = await sqlOne(
    `insert into app.truly_daily(account_id,day,source,sent,spam,delivered,bounced)
    select id,$2::date,'manual',$3,$4,$5,$6 from app.gmail_accounts
    where id=$1 and delivery_mode='trulyinbox' and deleted_at is null and role<>'test_inbox'
    on conflict(account_id,day,source) do update set sent=excluded.sent,spam=excluded.spam,
      delivered=excluded.delivered,bounced=excluded.bounced,observed_at=clock_timestamp()
      where $7::boolean
    returning day`,
    [accountId, value.date, value.sent, value.spam, value.delivered, value.bounced, value.replace],
  );
  if (!row)
    throw new HttpError(409, "truly_disabled", "Suivi désactivé ou relevé déjà enregistré pour cette date.");
  return json({ saved: true });
}

// Historical data is fetched on demand for the selected mailbox only.
// Public report tokens, addresses of seed inboxes and raw provider payloads stay server-side.
export async function deliveryHistory(request: Request) {
  const params = new URL(request.url).searchParams;
  const account = z.uuid().safeParse(params.get("account"));
  const days = Number(params.get("days") ?? 30);
  if (!account.success || ![7, 30, 90, 180].includes(days))
    throw new HttpError(400, "invalid_history", "Vérifie la boîte et la période.");
  const data = await sqlOne(
    `select
    (select coalesce(jsonb_agg(to_jsonb(d) order by day desc,source),'[]') from app.truly_daily d
      where account_id=$1 and day >= (now() at time zone 'UTC')::date-$2::int
        and day < (now() at time zone 'UTC')::date) as readings,
    (select coalesce(jsonb_agg(to_jsonb(r) order by r.at desc),'[]') from (
      select id,account_id,coalesce(observed_at,requested_at) as at,state,period,metrics,
        case when run_id is null then 'manual' else 'kernel' end as source
      from app.truly_kernel_reports where account_id=$1 and coalesce(observed_at,requested_at)>=now()-make_interval(days=>$2)) r) as reports,
    (select coalesce(jsonb_agg(to_jsonb(h) order by changed_at desc),'[]')
      from app.delivery_mode_history h where account_id=$1) as changes,
    (select coalesce(jsonb_agg(to_jsonb(c) order by requested_at desc),'[]') from (
      select t.id,t.account_id,t.service,t.status,t.requested_at,t.smtp_state,t.report_status,t.observed_at,t.error_code,
        r.classified,r.spam from agent_api.placement_checks t
      left join lateral (select count(*) filter(where outcome in ('inbox','spam','other')) as classified,
        count(*) filter(where outcome='spam') as spam from agent_api.placement_observations where check_id=t.id) r on true
      where t.account_id=$1) c) as tests,
    (select jsonb_agg(jsonb_build_object('at',b.observed_at,'metrics',b.metrics) order by b.observed_at)
      from (select distinct on (observed_at) observed_at,metrics from app.bobwork_snapshots
        where account_id=$1 order by observed_at desc,id desc limit 1000) b) as bobwork`,
    [account.data, days],
  );
  return json({ ...data, bobwork: bobworkHistory(data?.bobwork) });
}
