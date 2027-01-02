import type { Config, Context } from "@netlify/functions";
import { sqlOne, sqlQuery } from "../lib/db.mts";
import { collectTruly, kernelApi } from "../lib/truly-rest.mts";

type Claim = { ticket: string; profile_id: string; email: string };
const parisHour = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", hourCycle: "h23" });

export default async function syncTrulyRest(_request: Request, context: Context): Promise<Response> {
  // Netlify production schedule only. The two UTC candidates cover daylight saving;
  // the other invocation exits before reading a secret or making any network request.
  const now = new Date();
  // One owner-requested read-only browser trial; normal observations remain untouched.
  const trial = now.toISOString().startsWith("2027-01-02T16:0");
  if (context.deploy?.context !== "production" || (parisHour.format(now) !== "08" && !trial))
    return Response.json({ skipped: "outside_collection_window" });
  const key = process.env.KERNEL_API_KEY?.trim();
  if (!key) {
    console.warn("worker_truly_rest", { status: "kernel_key_unavailable" });
    return Response.json({ error: "kernel_key_unavailable" }, { status: 503 });
  }
  try {
    const claims = await sqlQuery<Claim>(trial ? "select ticket::text,profile_id,email from app.claim_truly_tab_trial()" : "select ticket::text,profile_id,email from app.claim_truly_rest()");
    const api = kernelApi(key);
    const total = { claimed: claims.length, observed: 0, evidence: 0, missing: 0, failedWrites: 0, closeFailures: 0 };
    // Two short, read-only sessions at a time; each session is closed in its own finally block.
    for (let i = 0; i < claims.length; i += 2) {
      await Promise.all(claims.slice(i, i + 2).map(async (claim) => {
        const r = await collectTruly(api, claim);
        if (!r.closed) total.closeFailures++;
        const args = [claim.ticket, r.state, JSON.stringify(r.metrics), r.snapshot] as const;
        const statement = trial ? "select app.finish_truly_tab_trial($1::uuid,$2::text,$3::jsonb,$4::text) as ok" : "select app.finish_truly_rest_with_snapshot($1::uuid,$2::text,$3::jsonb,$4::text) as ok";
        let saved: { ok: boolean } | null = null;
        try {
          saved = await sqlOne<{ ok: boolean }>(statement, args);
        } catch {
          try { saved = await sqlOne<{ ok: boolean }>(statement, args); } catch { /* same ticket, no effects to replay */ }
        }
        if (!saved?.ok) total.failedWrites++;
        else {
          if (r.snapshot) total.evidence++;
          if (r.state === "observed") total.observed++;
          else total.missing++;
        }
      }));
    }
    console.info("worker_truly_rest", total);
    return Response.json(total, { status: total.failedWrites || total.closeFailures ? 503 : 200 });
  } catch {
    console.error("worker_truly_rest", { status: "collection_unavailable" });
    return Response.json({ error: "collection_unavailable" }, { status: 503 });
  }
}

export const config: Config = { schedule: "0 6,7,16 * * *", background: true };
