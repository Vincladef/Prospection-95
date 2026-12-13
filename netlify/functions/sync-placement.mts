import { setTimeout as delay } from "node:timers/promises";
import type { Config, Context } from "@netlify/functions";
import { isProductionOutboundEnabled } from "../lib/auth.mts";
import { sqlOne, sqlTransaction } from "../lib/db.mts";
import { envFlag } from "../lib/env.mts";
import { sendGmailMessage } from "../lib/gmail.mts";
import { nextUtcDay, placementProviders, PlacementServiceError, placementSeedKey } from "../lib/placement-provider.mts";
import { placementWake } from "../lib/placement-wake.mts";
import { workerGovernor } from "../lib/worker-idle.mts";
import { workerFailure, workerResult } from "../lib/worker-response.mts";

interface Task {
  id: string;
  service: string;
  status: "allocating" | "observing";
  email: string;
  credential_id: string;
  lease_token: string;
  report_token: string | null;
  expires_at: string | null;
  smtp_at: string | null;
  poll_attempts: number;
  public_results_accepted: boolean;
}

const worker = "sync-placement";
const minute = 60_000;

async function startTest(task: Task): Promise<number | undefined> {
  let reservation;
  try {
    reservation = await placementProviders[task.service].reserve(task.email, task.public_results_accepted);
  } catch (error) {
    if (!(error instanceof PlacementServiceError)) throw error;
    const retry = error.status === 429 || error.status === 503;
    const at = error.status === 429 && task.service === "email_spam_tester"
      ? Math.max(error.retryAt ?? 0, nextUtcDay())
      : error.retryAt ?? Date.now() + 30 * minute;
    const state = retry ? "queued"
      : error.status >= 400 && error.status < 500 && error.status !== 408 ? "failed" : "creation_unknown";
    await sqlTransaction([
      {
        text: `update app.placement_checks set status=$3,error_code=$4,lease_token=null,lease_expires_at=null,
          next_action_at=$5 where id=$1 and lease_token=$2`,
        params: [task.id, task.lease_token, state, error.code, new Date(at).toISOString()],
      },
      {
        text: `update app.placement_services set last_error_code=$2,
          create_blocked_until=greatest(create_blocked_until,$3) where code=$1`,
        params: [task.service, error.code, retry ? new Date(at).toISOString() : null],
      },
    ]);
    return;
  }

  const byAddress = new Map(reservation.seeds.map(seed => [seed.address.toLowerCase(), seed]));
  const useProviderAsKey = task.service === "inbox_check";
  const seedRows = [...byAddress.values()].map(seed => ({
    seed_key: useProviderAsKey ? seed.provider : placementSeedKey(seed.address),
    provider: seed.provider, mailbox_type: seed.mailboxType,
  }));
  const addresses = [...byAddress.values()].map(seed => seed.address);
  const usable = seedRows.length >= 2 && seedRows.length <= 40
    && new Set(seedRows.map(seed => seed.seed_key)).size === seedRows.length
    && !byAddress.has(task.email.toLowerCase())
    && Date.parse(reservation.sendDeadline) > Date.now() + minute;

  const mutations = await sqlTransaction([
    {
      text: `update app.placement_services set last_available_count=$2,last_available_at=clock_timestamp(),
        last_error_code=$3 where code=$1`,
      params: [task.service, seedRows.length, usable ? null : "placement_unusable_seed_set"],
    },
    usable ? {
      text: "select app.prepare_placement_send($1,$2,$3,$4,$5,$6::jsonb) as ready",
      params: [task.id, task.lease_token, reservation.token, reservation.sendDeadline, reservation.expiresAt, JSON.stringify(seedRows)],
    } : {
      text: `update app.placement_checks set status='failed',error_code='placement_unusable_seed_set',
        lease_token=null,lease_expires_at=null where id=$1 and lease_token=$2`,
      params: [task.id, task.lease_token],
    },
  ]);
  if (mutations[1]?.[0]?.ready !== true) return;

  const canSend = async () => (await sqlOne<{ ready: boolean }>(
    "select app.placement_send_ready($1,$2) as ready", [task.id, task.lease_token],
  ))?.ready === true;

  let result: Awaited<ReturnType<typeof sendGmailMessage>> = { state: "blocked", code: "placement_sending_disabled" };
  if (await canSend()) {
    // All allocated recipients share a single SMTP message. It carries no CRM data,
    // personal signature, tracked link or commercial subject.
    result = await sendGmailMessage({
      fromEmail: task.email,
      fromName: "Prospection 95",
      credentialId: task.credential_id,
      recipient: addresses,
      subject: ["Prospection 95 - diagnostic technique", reservation.marker].filter(Boolean).join(" "),
      text: "Message technique de mesure du placement sur des boîtes témoins.",
      messageId: `<placement-${task.id}@mail.prospection95.local>`,
    }, canSend);
  }
  const normalizedKey = (address: string) => {
    const seed = byAddress.get(address.toLowerCase());
    return seed && (useProviderAsKey ? seed.provider : placementSeedKey(seed.address));
  };
  const keys = (rows: string[]) => rows.map(normalizedKey).filter(Boolean);
  const firstRead = Math.max(Date.now() + minute, reservation.firstReadAfter);
  const completed = await sqlTransaction([
    {
      text: "select app.finish_placement_smtp($1,$2,$3,$4,$5,$6) as saved",
      params: [task.id, task.lease_token, result.state, result.state === "accepted" ? null : result.code,
        result.state === "accepted" ? keys(result.accepted) : [],
        result.state === "accepted" ? keys(result.rejected) : []],
    },
    ...(result.state === "accepted" ? [{
      text: `update app.placement_checks set next_action_at=$2
        where id=$1 and status='observing' and smtp_state='accepted' and lease_token is null`,
      params: [task.id, new Date(firstRead).toISOString()],
    }] : []),
  ]);
  if (result.state === "accepted" && completed[0]?.[0]?.saved === true) return firstRead;
}

async function saveReport(task: Task, status: string | null, terminal: boolean, next: number, rows: object[], error: string | null) {
  await sqlOne("select app.save_placement_report($1,$2,$3,$4,$5,$6::jsonb,$7)", [
    task.id, task.lease_token, status, terminal, new Date(next).toISOString(), JSON.stringify(rows), error,
  ]);
}

async function readTest(task: Task) {
  const now = Date.now();
  const expires = task.expires_at ? Date.parse(task.expires_at) : now;
  const cutoff = Math.min(expires, (task.smtp_at ? Date.parse(task.smtp_at) : now) + 180 * minute);
  if (!task.report_token || now >= expires || task.poll_attempts >= 6) {
    await saveReport(task, null, true, now, [], "placement_report_unavailable");
    return;
  }
  try {
    const report = await placementProviders[task.service].report(task.report_token);
    await saveReport(task, report.status, report.terminal || now >= cutoff,
      report.nextPollAt, report.observations, report.error);
  } catch (error) {
    if (!(error instanceof PlacementServiceError)) throw error;
    const next = error.retryAt ?? now + 30 * minute * 2 ** Math.min(task.poll_attempts, 2);
    if (error.status === 429) {
      await sqlOne(`update app.placement_services set read_blocked_until=greatest(read_blocked_until,$2)
        where code=$1 returning code`, [task.service, new Date(next).toISOString()]);
    }
    await saveReport(task, null, next >= cutoff || [401, 403, 404, 410].includes(error.status), next, [], error.code);
  }
}

export default async function syncPlacement(_request: Request, _context: Context): Promise<Response> {
  if (!envFlag("PLACEMENT_DIAGNOSTICS_ENABLED", true)) return workerResult(worker, { ok: true, skipped: "disabled" });
  const cursor = await placementWake.read();
  if (cursor.skip || !await workerGovernor.shouldRun("placement") || !await workerGovernor.claimRoutineWindow("placement")) {
    return workerResult(worker, { ok: true, skipped: "idle" });
  }
  const started = Date.now();
  const allowSend = isProductionOutboundEnabled();
  let processed = 0;
  try {
    if (allowSend) await sqlOne("select app.plan_placement_day(clock_timestamp()) as queued");
    // The aligned cron handles a bounded batch and performs no upstream work
    // when the database has no due tests. A partial report resumes next slot.
    let firstRead: number | undefined;
    let waited = false;
    while (processed < 3 && Date.now() - started < 150_000) {
      const task = await sqlOne<Task>("select * from app.claim_placement_check($1,$2)", [
        Object.keys(placementProviders), allowSend,
      ]);
      if (!task) {
        if (waited || !firstRead || firstRead - started > 120_000) break;
        // A newly accepted test can have results within this compute wake.
        // Perform one follow-up only, after the provider's announced delay.
        waited = true;
        await delay(Math.max(0, firstRead - Date.now()));
        continue;
      }
      if (task.status === "allocating") {
        const at = await startTest(task);
        if (at && (!firstRead || at < firstRead)) firstRead = at;
      } else {
        await readTest(task);
      }
      processed++;
    }
    const wake = await sqlOne<{ due_at: string | null }>("select app.placement_next_wake(clock_timestamp(),$1) as due_at", [allowSend]);
    await placementWake.remember(cursor, wake?.due_at);
    if (processed) console.info("placement_jobs_processed", { processed });
    return workerResult(worker, { ok: true, processed });
  } catch (error) {
    await workerGovernor.quotaFailure("placement", error);
    return workerFailure(worker, error);
  }
}

export const config: Config = { schedule: "*/30 * * * *", background: true };
