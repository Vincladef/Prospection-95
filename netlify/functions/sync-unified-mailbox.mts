import type { Config, Context } from "@netlify/functions";
import { randomUUID } from "node:crypto";
import { processMailboxJob, refreshMailboxThread } from "../lib/unified-mailbox-sync.mts";
import { workerFailure, workerResult } from "../lib/worker-response.mts";
import { workerGovernor } from "../lib/worker-idle.mts";

const routineThreadWindowMs = 60 * 60_000;

export default async function syncUnifiedMailbox(_request: Request, _context: Context): Promise<Response> {
  const worker = `netlify-unified-mail-${randomUUID()}`;
  if (!await workerGovernor.shouldRun("unified")) return workerResult(worker, { ok: true, skipped: "idle" });
  const started = Date.now();
  try {
    const interactive = await workerGovernor.isInteractive();
    const routineWindow = interactive || await workerGovernor.claimRoutineWindow("unified", routineThreadWindowMs);
    const jobLimit = interactive ? 3 : 45;
    const threadLimit = interactive ? 1 : 15;
    let operations = 0;
    let queueExhausted = false;
    // Keep the existing batch sizes and let authenticated activity use the
    // minute schedule for both queued actions and thread refreshes.
    for (let i = 0; i < jobLimit && Date.now() - started < 120_000; i++) {
      if (!await processMailboxJob()) { queueExhausted = true; break; }
      operations++;
    }
    let refreshed = 0;
    let historyPending = false;
    let lastRefresh: Awaited<ReturnType<typeof refreshMailboxThread>> | undefined;
    for (let i = 0; i < threadLimit && Date.now() - started < 150_000; i++) {
      // Limit background refreshes of caught-up threads, including when
      // scheduled invocations overlap. Priority work retains the full budget.
      const allowRoutine = routineWindow && (interactive || Date.now() - started < 60_000);
      lastRefresh = await refreshMailboxThread(interactive, allowRoutine, () => { historyPending = true; });
      if (!lastRefresh) break;
      refreshed++;
    }
    // Requested and incomplete threads are claimed first. Hitting the limit
    // with routine work alone is expected and can wait for the next window.
    const catchup = !queueExhausted || lastRefresh === undefined || lastRefresh === "priority" || historyPending;
    if (catchup) await workerGovernor.keepActive("unified");
    else await workerGovernor.rest("unified");
    console.info("worker_unified_sync", { operations, refreshed, historyPending, catchup, interactive, routineWindow });
    return workerResult(worker, { ok: true, operations, refreshed, historyPending, catchup });
  } catch (error) {
    await workerGovernor.quotaFailure("unified", error);
    return workerFailure(worker, error);
  }
}
export const config: Config = { schedule: "* * * * *", background: true };
