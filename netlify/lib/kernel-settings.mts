import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parisDay, profilePattern, periods, metricLabels } from "../../src/lib/truly-kernel.ts";
import { sqlOne } from "./db.mts";
import { HttpError, json, parseJson } from "./http.mts";

export const kernelSchema = z.object({
  profile: z.string().trim().regex(profilePattern).nullable(),
  authorizedUntil: z.iso.date().nullable(),
  exceptionConfirmed: z.boolean().default(false),
  reconnected: z.boolean().default(false),
});
export interface KernelFields {
  kernel_profile_id?: string | null;
  kernel_until?: string | null;
  kernel_binding?: string | null;
}

export function kernelSettings(
  input: z.infer<typeof kernelSchema> | undefined,
  previous: KernelFields | undefined,
  mode: string,
  emailChanged: boolean,
  apiEnabled: boolean,
) {
  const previousId = previous?.kernel_profile_id ?? null;
  const profile = emailChanged ? null : input ? input.profile : previousId;
  if (emailChanged && input?.profile)
    throw new HttpError(409, "kernel_address", "Enregistre la nouvelle adresse avant d’associer un profil.");
  const allowed = mode === "trulyinbox" && !apiEnabled && !!profile;
  const oldUntil = previous?.kernel_until ?? null;
  const until = allowed ? (input ? input.authorizedUntil : oldUntil) : null;
  if (input?.authorizedUntil && (!allowed || !input.exceptionConfirmed || input.authorizedUntil < parisDay()))
    throw new HttpError(
      422,
      "kernel_permission",
      "Vérifie l’autorisation spécifique de TrulyInbox, sa date et le mode de collecte.",
    );
  const reset = previousId !== profile || oldUntil !== until || input?.reconnected;
  const binding = profile ? (reset ? randomUUID() : (previous?.kernel_binding ?? randomUUID())) : null;
  return { profile, until, binding };
}

const manualSchema = z.object({
  period: z.enum(Object.keys(periods) as [keyof typeof periods, ...(keyof typeof periods)[]]),
  metrics: z.record(z.string(), z.number().min(0).max(1000000)),
  id: z.uuid(),
});
export async function manualKernelReport(request: Request, accountId: string) {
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
    select $1,id,kernel_binding,'observed',$3,$4::jsonb,clock_timestamp() from app.gmail_accounts
    where id=$2 and delivery_mode='trulyinbox' and deleted_at is null and kernel_profile_id is not null
    on conflict(id) do nothing returning id`,
    [id, accountId, period, JSON.stringify(metrics)],
  );
  if (!row)
    throw new HttpError(
      409,
      "kernel_report_conflict",
      "Vérifie le profil associé et les relevés déjà enregistrés.",
    );
  return json({ saved: true });
}
