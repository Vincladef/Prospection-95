import { createHash, timingSafeEqual } from "node:crypto";

const endpoint = "https://api.onkernel.com/browsers";
const expected = Buffer.from("aea05d5a5f5649c788d239d85d8251c2e9aa8da1ed321ea537d4dc02f6b78aab", "hex");
const expires = Date.parse("2026-12-26T15:00:00Z");

function reply(status, result) {
  return Response.json({ result }, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

export default async function (request, context) {
  if (context?.deploy?.context !== "deploy-preview" || Date.now() >= expires) {
    return reply(404, "not_found");
  }
  if (request.method !== "POST") return reply(405, "method_not_allowed");
  const auth = request.headers.get("authorization") ?? "";
  if (!/^Bearer [a-f0-9]{64}$/.test(auth) ||
      !timingSafeEqual(expected, createHash("sha256").update(auth.slice(7)).digest())) {
    return reply(401, "probe_unauthorized");
  }
  const key = Netlify.env.get("KERNEL_API_KEY")?.trim();
  if (!key) return reply(503, "kernel_key_unavailable_in_preview");

  try {
    const upstream = await fetch(endpoint, {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(7000),
    });
    try { await upstream.body?.cancel(); } catch {}
    if (upstream.ok) return reply(200, "kernel_authenticated");
    if (upstream.status === 401) return reply(502, "kernel_key_rejected");
    if (upstream.status === 403) return reply(502, "kernel_permission_denied");
    if (upstream.status === 429) return reply(502, "kernel_rate_limited");
    return reply(502, "kernel_unexpected_status");
  } catch {
    return reply(502, "kernel_unreachable");
  }
}
