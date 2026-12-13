import { fetchBobworkAccounts, fetchBobworkResources } from "./bobwork.mts";
import { sqlOne, sqlQuery, sqlTransaction } from "./db.mts";

function safeRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { value: String(value) };
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !/secret|password|token|api.?key|credential|authorization/i.test(key))
    .slice(0, 50));
}

function safeValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[profondeur limitée]";
  if (Array.isArray(value)) return value.slice(0, 500).map((item) => safeValue(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !/secret|password|token|api.?key|credential|authorization/i.test(key))
    .slice(0, 250)
    .map(([key, item]) => [key, safeValue(item, depth + 1)]));
}

function scalarField(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if ((typeof value === "string" || typeof value === "number") && String(value).trim()) return String(value).trim();
  }
  return null;
}

function booleanField(record: Record<string, unknown>, ...keys: string[]): boolean | null {
  for (const key of keys) if (typeof record[key] === "boolean") return record[key] as boolean;
  return null;
}

export interface BobworkSyncResult {
  claimed: boolean;
  records: number;
  observedAt: string | null;
  sourceUrl: string | null;
  resources: string[];
}

export async function syncBobworkAccounts(force = false): Promise<BobworkSyncResult> {
  let claimed = false;
  try {
    const connection = await sqlOne<{ singleton: boolean }>(`
      update app.bobwork_connections
      set status = 'configured', last_sync_at = clock_timestamp(), last_error_code = null, updated_at = clock_timestamp()
      where singleton
        and exists(select 1 from app.gmail_accounts where delivery_mode='bobwork' and deleted_at is null and role<>'test_inbox')
        and ($1::boolean or last_sync_at is null or last_sync_at < clock_timestamp() - interval '5 hours')
      returning singleton
    `, [force]);
    if (!connection) return { claimed: false, records: 0, observedAt: null, sourceUrl: null, resources: [] };
    claimed = true;

    const [result, extraResources] = await Promise.all([fetchBobworkAccounts(), fetchBobworkResources()]);
    const records = result.records.slice(0, 100);
    const payload = records.map(raw => {
      const record = safeRecord(raw);
      const email = scalarField(record, "email", "emailAddress", "email_address", "address")?.toLowerCase() ?? null;
      const explicitState = scalarField(record, "warmupState", "warmup_state", "warmupStatus", "warmup_status", "status")?.toLowerCase();
      const warmupState = explicitState && ["active", "paused", "interrupted", "inactive", "unknown"].includes(explicitState)
        ? explicitState
        : "unknown";
      const connected = booleanField(record, "connected", "isConnected", "is_connected");
      return {email,ref:scalarField(record,"id","accountId","account_id","mailboxId","mailbox_id","email"),
        connected,state:warmupState,metrics:safeValue(record)};
    });
    const [saved] = await sqlTransaction([{
      text:`insert into app.bobwork_snapshots
        (account_id,remote_account_ref,connected,warmup_state,metrics,anomalies,observed_at)
        select a.id,x.ref,x.connected,x.state,x.metrics,'[]'::jsonb,$2::timestamptz
        from jsonb_to_recordset($1::jsonb) x(email text,ref text,connected boolean,state text,metrics jsonb)
        join app.gmail_accounts a on lower(a.email)=lower(x.email)
        where a.deleted_at is null and a.role<>'test_inbox' and a.delivery_mode='bobwork'
        returning account_id`,
      params:[JSON.stringify(payload),result.observedAt]
    }, ...extraResources.map(resource=>({
      text:`insert into app.bobwork_api_snapshots (resource, payload, source_url, observed_at)
        values ($1,$2::jsonb,$3,$4::timestamptz) on conflict (resource, observed_at) do nothing`,
      params:[resource.resource,JSON.stringify(safeValue(resource.payload)),resource.sourceUrl,resource.observedAt]
    })),{
      text:`update app.bobwork_connections
        set status='connected',last_sync_at=$1::timestamptz,last_error_code=null,updated_at=clock_timestamp()
        where singleton`,params:[result.observedAt]
    }]);
    return { claimed: true, records: saved.length, observedAt: result.observedAt, sourceUrl: result.sourceUrl, resources: ["mailboxes", ...extraResources.map((item) => item.resource)] };
  } catch (error) {
    if (claimed) {
      const code = String((error as { code?: unknown }).code ?? (error as Error).name ?? "bobwork_sync_failed").slice(0, 120);
      await sqlQuery(`
        update app.bobwork_connections
        set status = 'error', last_error_code = $1, updated_at = clock_timestamp()
        where singleton
      `, [code]).catch(() => undefined);
    }
    throw error;
  }
}
