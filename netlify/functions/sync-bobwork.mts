import { randomUUID } from "node:crypto";
import type { Config, Context } from "@netlify/functions";
import { env } from "../lib/env.mts";
import { sqlOne } from "../lib/db.mts";
import { syncBobworkAccounts } from "../lib/bobwork-sync.mts";
import { syncTruly } from "../lib/warmup-sync.mts";
import { warmupWake } from "../lib/placement-wake.mts";
import { workerFailure, workerResult } from "../lib/worker-response.mts";

export default async function syncBobwork(_request: Request, _context: Context): Promise<Response> {
  const worker = `netlify-bobwork-${randomUUID()}`;
  const cursor = await warmupWake.read();
  if (cursor.skip) return workerResult(worker, { ok: true, skipped: "idle" });
  try {
    const active = await sqlOne<{ bob: boolean; next_read: string | null }>(`
      select bool_or(a.delivery_mode='bobwork') as bob,
        min(coalesce((v.metadata->>'nextRead')::timestamptz,now())) filter(
          where a.delivery_mode='trulyinbox' and v.verification_status<>'failed') as next_read
      from app.gmail_accounts a left join vault.credentials v on v.id=a.truly_credential_id and v.retired_at is null
      where a.deleted_at is null and a.role<>'test_inbox'`);
    const bob = active?.bob && env("BOBWORK_API")?.trim();
    const due = !!active?.next_read && new Date(active.next_read).getTime() <= Date.now();
    if (!bob && !due) {
      await warmupWake.remember(cursor, active?.next_read);
      return workerResult(worker, { ok: true, skipped: "idle" });
    }
    const [result, truly] = await Promise.allSettled([
      bob ? syncBobworkAccounts(false) : null,
      due ? syncTruly() : 0,
    ]);
    if (result.status === "rejected") throw result.reason;
    if (truly.status === "rejected") throw truly.reason;
    return workerResult(worker, { ok: true, records: result.value?.records ?? 0, truly: truly.value });
  } catch (error) {
    return workerFailure(worker, error);
  }
}

export const config: Config = { schedule: "0 */6 * * *", background: true };
