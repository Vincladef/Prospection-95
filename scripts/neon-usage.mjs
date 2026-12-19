// Read-only control plane. Never connect to Postgres to check whether it sleeps.
import { readFile } from "node:fs/promises";

const projectId = "snowy-math-99695975";
const key = process.env.NEON_API_KEY;
if (!key) throw new Error("NEON_API_KEY is required in the operator shell only.");

async function get(path) {
  const response = await fetch("https://console.neon.tech/api/v2/projects/" + projectId + path, {
    headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error("Neon API HTTP " + response.status);
  return response.json();
}

const [{ project }, { endpoints }] = await Promise.all([get(""), get("/endpoints")]);
const { compute_time_seconds: compute, active_time_seconds: active,
  consumption_period_start: start, consumption_period_end: end } = project;
const periodHours = (Date.parse(end) - Date.parse(start)) / 3_600_000;
if (![compute, active, periodHours].every(Number.isFinite) || periodHours <= 0) {
  throw new Error("Missing usage counters or invalid period");
}
const hours = seconds => Number((seconds / 3600).toFixed(3));
const snapshot = {
  projectId, start, end, at: new Date().toISOString(), compute, active,
  cuHours: hours(compute), activeHours: hours(active),
  endpoints: endpoints.map(e => ({
    id: e.id, state: e.current_state, started: e.started_at, suspended: e.suspended_at, lastActive: e.last_active,
  })),
};
if (process.argv[2]) {
  const prev = JSON.parse(await readFile(process.argv[2], "utf8"));
  const elapsed = (Date.parse(snapshot.at) - Date.parse(prev.at)) / 3_600_000;
  if (prev.projectId !== projectId || prev.start !== start || prev.end !== end ||
      !Number.isFinite(elapsed) || elapsed <= 0 || !Number.isFinite(prev.compute) ||
      !Number.isFinite(prev.active) || prev.compute > compute || prev.active > active) {
    throw new Error("Use a previous snapshot from the same project and billing period");
  }
  snapshot.delta = {
    elapsedHours: Number(elapsed.toFixed(3)), cuHours: hours(compute - prev.compute),
    activeHours: hours(active - prev.active),
    // Counters can lag. Avoid extrapolating short intervals.
    projectedFullPeriodCuHours: elapsed >= 24 ? hours((compute - prev.compute) * periodHours / elapsed) : null,
  };
}
console.log(JSON.stringify(snapshot, null, 2));
