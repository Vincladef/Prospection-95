import { createHash } from "node:crypto";
import { z } from "zod";

export interface PlacementSeed {
  address: string;
  provider: string;
  mailboxType: string | null;
}

type Outcome = "inbox" | "spam" | "other" | "pending" | "not_received" | "unknown";

export interface PlacementObservation {
  seed_key: string;
  outcome: Outcome;
  category: string | null;
  observed_at: string | null;
}

interface Reservation {
  token: string;
  marker: string | null;
  sendDeadline: string;
  expiresAt: string;
  firstReadAfter: number;
  seeds: PlacementSeed[];
}

interface Report {
  terminal: boolean;
  status: string;
  error: string | null;
  nextPollAt: number;
  observations: PlacementObservation[];
}

export interface PlacementProvider {
  reserve(sender: string, publicResultsAccepted: boolean): Promise<Reservation>;
  report(token: string): Promise<Report>;
}

export class PlacementServiceError extends Error {
  constructor(public readonly code: string, public readonly status = 0, public readonly retryAt?: number) {
    super(code);
  }
}

const date = z.iso.datetime({ offset: true });
const safeToken = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const mailboxProvider = z.string().regex(/^[a-z0-9._-]{1,40}$/);
const seedAddress = z.email().max(254);
const dayMs = 86_400_000;

export function placementSeedKey(address: string): string {
  return createHash("sha256").update(address.toLowerCase()).digest("hex");
}

export function quotaRetryAt(header: string | null, body: unknown, now = Date.now()): number {
  const hints: number[] = [];
  if (header) hints.push(/^\d+$/.test(header.trim()) ? now + Number(header) * 1000 : Date.parse(header));
  const readReset = (value: unknown) => {
    if (typeof value !== "string" && typeof value !== "number") return;
    if (/^\d+$/.test(String(value))) {
      const timestamp = Number(value);
      hints.push(timestamp < 1e12 ? timestamp * 1000 : timestamp);
    } else {
      hints.push(Date.parse(String(value)));
    }
  };
  if (body && typeof body === "object") {
    const payload = body as Record<string, unknown>;
    for (const candidate of [payload, payload.detail, payload.quota, payload.error]) {
      if (!candidate || typeof candidate !== "object") continue;
      const fields = candidate as Record<string, unknown>;
      readReset(fields.reset_at ?? fields.resetAt ?? fields.resets_at);
      const seconds = Number(fields.retry_after_seconds);
      if (seconds > 0) hints.push(now + seconds * 1000);
    }
  }
  const valid = hints.filter(value => Number.isFinite(value) && value > now && value < 8.64e15);
  return valid.length ? Math.max(now + 60_000, ...valid) : now + 30 * 60_000;
}

export function nextUtcDay(now = Date.now()): number {
  return (Math.floor(now / dayMs) + 1) * dayMs;
}

function transport(origin: string, fetcher: typeof fetch) {
  return async (path: string, body?: object): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetcher(origin + path, {
        method: body ? "POST" : "GET",
        headers: body ? { accept: "application/json", "content-type": "application/json" } : { accept: "application/json" },
        body: body && JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new PlacementServiceError("placement_network_error");
    }
    const value: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const retryAt = response.status === 429 || response.status === 503
        ? quotaRetryAt(response.headers.get("retry-after"), value) : undefined;
      throw new PlacementServiceError(`placement_http_${response.status}`, response.status, retryAt);
    }
    return value;
  };
}

function decode<T>(schema: z.ZodType<T>, value: unknown, error: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new PlacementServiceError(error);
  return parsed.data;
}

const estPath = "/api/v1/placement";
const estSeed = z.object({
  address: seedAddress.nullish(),
  provider: mailboxProvider,
  kind: z.string().max(120).nullish(),
  available: z.boolean().optional(),
  placement: z.string().max(40).nullish(),
  observed_at: date.nullish(),
  category: z.string().max(40).nullish(),
  coverage: z.string().max(40).nullish(),
});
const estReport = z.object({
  status: z.enum(["waiting", "complete", "timed_out"]),
  provider_error: z.unknown().optional(),
  results: z.array(estSeed).default([]),
  poll_after_seconds: z.number().positive().optional(),
  next_poll_at: date.nullish(),
  fleet: z.object({ status: z.enum(["observing", "settling", "finished"]), results: z.array(estSeed) }).nullish(),
});
const estReservation = estReport.extend({
  slug: safeToken,
  marker: z.string().regex(/^[A-Za-z0-9_-]{4,128}$/),
  deadline: date,
  expires_at: date,
});

function estOutcomes(row: z.infer<typeof estSeed>, terminal: boolean): Outcome {
  if (row.placement === "spam") return "spam";
  if (["primary", "promotions", "inbox", "updates", "social", "forums"].includes(row.placement ?? "")) return "inbox";
  if (row.placement === "other") return "other";
  if (row.placement === "not_observed" && terminal && row.available !== false) return "not_received";
  if (!terminal && row.placement === "pending") return "pending";
  return "unknown";
}

export function emailSpamTester(fetcher = fetch): PlacementProvider & { availability(): Promise<string[]> } {
  const request = transport("https://email-spam-tester.com", fetcher);
  return {
    async availability() {
      const result = decode(z.object({ providers: z.array(mailboxProvider) }), await request(estPath + "/availability"), "placement_invalid_availability");
      return [...new Set(result.providers)].sort();
    },
    async reserve(_sender, publicResultsAccepted) {
      if (!publicResultsAccepted) throw new PlacementServiceError("placement_public_consent_required", 403);
      const result = decode(estReservation, await request(estPath, { public_results_accepted: true }), "placement_invalid_reservation");
      const rows = [...result.results, ...(result.fleet?.results ?? [])];
      const seeds = rows.filter(row => row.available !== false && row.address).map(row =>
        ({ address: row.address!, provider: row.provider, mailboxType: row.kind ?? null }));
      return {
        token: result.slug,
        marker: result.marker,
        sendDeadline: result.deadline,
        expiresAt: result.expires_at,
        firstReadAfter: Math.max(Date.now() + (result.poll_after_seconds ?? 60) * 1000,
          result.next_poll_at ? Date.parse(result.next_poll_at) : 0),
        seeds,
      };
    },
    async report(token) {
      const result = decode(estReport, await request(estPath + "/" + encodeURIComponent(token)), "placement_invalid_report");
      const terminal = result.status !== "waiting" && (!result.fleet || result.fleet.status === "finished");
      const rows = [...result.results, ...(result.fleet?.results ?? [])];
      const observed = rows.filter(row => row.address).map(row => ({
        seed_key: placementSeedKey(row.address!),
        outcome: estOutcomes(row, terminal),
        category: row.category && row.category !== "unknown" ? row.category : row.placement ?? null,
        observed_at: row.observed_at ?? null,
      }));
      return {
        terminal,
        status: result.fleet && result.fleet.status !== "finished" ? result.fleet.status : result.status,
        error: result.provider_error ? "placement_upstream_unavailable" : null,
        nextPollAt: Math.max(Date.now() + (result.poll_after_seconds ?? 60) * 1000, result.next_poll_at ? Date.parse(result.next_poll_at) : 0),
        observations: observed,
      };
    },
  };
}

const inboxCheckProviders: Record<string, string> = {
  gmail: "gmail", outlook: "outlook", "yahoo mail": "yahoo", yahoo: "yahoo",
  "icloud mail": "icloud", icloud: "icloud",
};
const icProviders = ["gmail", "outlook", "yahoo", "icloud"];
const icReservation = z.object({
  token: safeToken,
  expires_at: date,
  send_to: z.array(z.object({ email: seedAddress, provider: z.string() })),
});
const icReport = z.object({
  status: z.enum(["waiting", "checking", "done", "expired"]),
  results: z.array(z.object({
    provider_id: mailboxProvider.optional(),
    provider: z.string(),
    placement: z.string(),
    folder: z.string().max(120).nullish(),
    received_at: date.nullish(),
    received_sender_verified: z.boolean().nullish(),
  })),
});

export function inboxCheck(fetcher = fetch): PlacementProvider {
  const request = transport("https://check.live-direct-marketing.online", fetcher);
  return {
    async reserve(sender) {
      const result = decode(icReservation, await request("/api/tests", {
        email: sender, providers: icProviders, senderLinkReports: false,
        placementChangeAlertsEnabled: false, finalReportEnabled: false,
      }), "placement_invalid_reservation");
      const seeds = result.send_to.flatMap(seed => {
        const provider = inboxCheckProviders[seed.provider.toLowerCase()];
        return provider ? [{ address: seed.email, provider, mailboxType: null }] : [];
      });
      return { token: result.token, marker: null, sendDeadline: result.expires_at, expiresAt: result.expires_at,
        firstReadAfter: Date.now() + 60_000, seeds };
    },
    async report(token) {
      const result = decode(icReport, await request("/api/tests/" + encodeURIComponent(token)), "placement_invalid_report");
      const terminal = result.status === "done" || result.status === "expired";
      return {
        terminal,
        status: result.status,
        error: null,
        nextPollAt: Date.now() + 60_000,
        observations: result.results.flatMap(row => {
          const provider = row.provider_id ?? inboxCheckProviders[row.provider.toLowerCase()];
          if (!provider || !icProviders.includes(provider)) return [];
          let outcome: Outcome = "unknown";
          if (row.received_at && row.received_sender_verified !== false) {
            if (row.placement === "inbox" || row.placement === "spam" || row.placement === "other") outcome = row.placement;
          } else if (terminal && row.placement === "not_received") outcome = "not_received";
          else if (!terminal && row.placement === "pending") outcome = "pending";
          // The live guest report omits seed addresses and this adapter requests one per provider.
          return [{ seed_key: provider, outcome, category: row.folder ?? null, observed_at: row.received_at ?? null }];
        }),
      };
    },
  };
}

export const placementProviders: Record<string, PlacementProvider> = {
  email_spam_tester: emailSpamTester(),
  inbox_check: inboxCheck(),
};
