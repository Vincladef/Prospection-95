import { decryptSecret } from "./credentials.mts";
import { sqlQuery } from "./db.mts";
import { HttpError } from "./http.mts";
import { readTruly } from "./trulyinbox.mts";

interface Task {
  id: string;
  email: string;
  workspace: string;
  remote: number;
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  auth_tag: Uint8Array;
  key_version: number;
}

async function collect(task: Task) {
  try {
    const key = await decryptSecret({ ...task, authTag: task.auth_tag, keyVersion: task.key_version });
    const result = await readTruly({ key, workspace: task.workspace }, task.email, task.remote);
    return { id: task.id, status: result.status, days: result.days };
  } catch (error) {
    const failure = error instanceof HttpError ? error.code : "truly_unavailable";
    const retry =
      error instanceof HttpError && error.status === 429
        ? (error.details as { retryAt: number }).retryAt
        : undefined;
    return { id: task.id, failure, retry: retry ? new Date(retry).toISOString() : undefined, days: [] };
  }
}

// Claim in one round trip. A failed worker can resume at the next six-hour slot.
// The day key makes overlapping 30-day windows idempotent.
export async function syncTruly() {
  const tasks = await sqlQuery<Task>(`
    with due as (
      select v.id,a.email from app.gmail_accounts a join vault.credentials v on v.id=a.truly_credential_id
      where a.delivery_mode='trulyinbox' and a.deleted_at is null and a.role<>'test_inbox'
        and v.kind='trulyinbox' and v.retired_at is null and v.verification_status<>'failed'
        and coalesce((v.metadata->>'nextRead')::timestamptz,'-infinity')<=now()
      order by v.last_verified_at nulls first,v.id limit 20 for update of v skip locked
    ) update vault.credentials v set metadata=v.metadata||jsonb_build_object('nextRead',now()+interval '1 hour')
    from due where due.id=v.id
    returning v.id,due.email,v.metadata->>'workspace' as workspace,(v.metadata->>'remoteId')::bigint::float8 as remote,
      v.ciphertext,v.nonce,v.auth_tag,v.key_version`);
  if (!tasks.length) return 0;
  const results = [];
  for (let offset = 0; offset < tasks.length; offset += 4) {
    results.push(...(await Promise.all(tasks.slice(offset, offset + 4).map(collect))));
  }
  await saveTrulyResults(results);
  return tasks.length;
}

export async function saveTrulyResults(results: Awaited<ReturnType<typeof collect>>[]) {
  await sqlQuery(
    `
    with incoming as (
      select x.*,a.id as account_id from jsonb_to_recordset($1::jsonb)
        x(id uuid,status text,days jsonb,failure text,retry timestamptz)
      join app.gmail_accounts a on a.truly_credential_id=x.id
      where a.delivery_mode='trulyinbox' and a.deleted_at is null
    ), updated as (
      update vault.credentials v set
        verification_status=case when i.failure in ('truly_access','truly_plan','truly_mismatch') then 'failed'
          when i.failure is null then 'verified' else 'unverified' end,
        verification_error_code=i.failure,
        last_verified_at=case when i.failure is null then now() else last_verified_at end,
        metadata=v.metadata||jsonb_build_object('status',coalesce(i.status,'unknown'),'nextRead',
          case when i.failure is null then date_trunc('day',now(),'UTC')+interval '24 hours'
            else greatest(i.retry,now()+interval '1 hour') end)
      from incoming i where v.id=i.id and v.retired_at is null
      returning i.account_id,i.days
    ) insert into app.truly_daily(account_id,day,source,sent,spam,delivered,bounced)
      select u.account_id,d.date,'api',d.sent,d."spamDetected",d.delivered,d.bounced from updated u
      cross join lateral jsonb_to_recordset(u.days) d(date date,sent integer,"spamDetected" integer,delivered integer,bounced integer)
      on conflict(account_id,day,source) do update set sent=excluded.sent,spam=excluded.spam,
        delivered=excluded.delivered,bounced=excluded.bounced,observed_at=now()
      where (truly_daily.sent,truly_daily.spam,truly_daily.delivered,truly_daily.bounced)
        is distinct from (excluded.sent,excluded.spam,excluded.delivered,excluded.bounced)
  `,
    [JSON.stringify(results)],
  );
}
