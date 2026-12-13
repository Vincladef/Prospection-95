import { kernelSchema,kernelSettings,type KernelFields } from "./kernel-settings.mts";
import { z } from "zod";
import { stopToCheck, type DeliveryMode, type Warmup } from "../../src/lib/delivery-mode.ts";
import { pauseBobwork } from "./bobwork.mts";
import { readCredential, storeCredential } from "./credentials.mts";
import { sqlOne } from "./db.mts";
import { HttpError, json, parseJson } from "./http.mts";
import { pauseTruly, readTruly, trulyAccess } from "./trulyinbox.mts";
import { saveTrulyResults } from "./warmup-sync.mts";
import { placementWake, warmupWake } from "./placement-wake.mts";

export const modeFields = {
  deliveryMode: z.enum(["email_spam_tester", "bobwork", "trulyinbox", "off"]).optional(),
  stopped: z.enum(["bobwork", "trulyinbox"]).optional(),
  truly: trulyAccess.optional(),
  kernel: kernelSchema.optional(),
  removeTrulyKey: z.boolean().optional(),
};
export interface StoredMode extends KernelFields {
  email: string;
  role: string;
  delivery_mode: DeliveryMode;
  stop_pending: Warmup | null;
  truly_credential_id: string | null;
  version: string | number;
}
const changeSchema = z.object({ ...modeFields, email: z.string().optional(), role: z.string().optional() });
type Change = z.infer<typeof changeSchema>;

export async function prepareMode(value: Change, before?: StoredMode) {
  const email = (value.email ?? before?.email ?? "").trim().toLowerCase();
  const mode =
    (value.role ?? before?.role) === "test_inbox"
      ? "off"
      : (value.deliveryMode ?? before?.delivery_mode ?? "email_spam_tester");
  let pending = stopToCheck(before?.delivery_mode ?? "off", before?.stop_pending ?? null, mode);
  if (value.stopped === pending) pending = null;
  if (pending && (mode === "bobwork" || mode === "trulyinbox"))
    throw new HttpError(
      409,
      "stop_required",
      "Confirme d’abord l’arrêt du préchauffage précédent chez le fournisseur.",
    );
  const emailChanged = before && before.email.toLowerCase() !== email;
  if (
    emailChanged &&
    (before.delivery_mode === "bobwork" || before.delivery_mode === "trulyinbox" || before.stop_pending)
  )
    throw new HttpError(
      409,
      "stop_before_edit",
      "Désactive et confirme le préchauffage de l’ancienne adresse avant de la modifier.",
    );
  let linked = value.removeTrulyKey || emailChanged ? null : (before?.truly_credential_id ?? null);
  const kernel=kernelSettings(value.kernel,before,mode,!!emailChanged,!!linked || !!value.truly);
  let report: Awaited<ReturnType<typeof readTruly>> | undefined;
  if (value.truly) {
    if (mode !== "trulyinbox" || value.removeTrulyKey)
      throw new HttpError(422, "truly_mode", "Sélectionne TrulyInbox pour associer cette clé.");
    report = await readTruly(value.truly, email);
    const { remoteId, status } = report;
    linked = (
      await storeCredential({
        kind: "trulyinbox",
        label: email,
        secret: value.truly.key,
        metadata: { workspace: value.truly.workspace, remoteId, status },
      })
    ).id;
  }
  return { mode, pending, linked, report, kernel };
}

export async function wakeDelivery({ linked, report }: Awaited<ReturnType<typeof prepareMode>>) {
  if (linked && report) {
    // If the initial import fails, the new credential is still due at the next slot.
    await saveTrulyResults([{ id: linked, days: report.days, status: report.status }]).catch(() =>
      console.warn("truly_initial_import_deferred"),
    );
  }
  await Promise.all([placementWake.wake(), warmupWake.wake()]);
}

export async function verifyTruly(request: Request) {
  const value = await parseJson(request, trulyAccess.extend({ email: z.email() }));
  const result = await readTruly(value, value.email);
  return json({ status: result.status, days: result.days.length });
}

export async function addTrulyReading(request: Request, accountId: string) {
  const value = await parseJson(
    request,
    z.object({
      date: z.iso.date(),
      sent: z.number().int().min(0).max(1000000),
      spam: z.number().int().nonnegative(),
    }),
  );
  if (value.spam > value.sent || value.date >= new Date().toISOString().slice(0, 10))
    throw new HttpError(422, "invalid_day", "Vérifie les volumes et sélectionne une journée UTC terminée.");
  const row = await sqlOne(
    `insert into app.truly_daily(account_id,day,source,sent,spam)
    select id,$2::date,'manual',$3,$4 from app.gmail_accounts
    where id=$1 and delivery_mode='trulyinbox' and deleted_at is null and role<>'test_inbox'
    on conflict(account_id,day,source) do update set sent=excluded.sent,spam=excluded.spam,observed_at=clock_timestamp()
    returning day`,
    [accountId, value.date, value.sent, value.spam],
  );
  if (!row) throw new HttpError(409, "truly_disabled", "TrulyInbox est désactivé pour ce compte.");
  return json({ saved: true });
}

export async function pauseWarmup(request: Request, id: string) {
  const value = await parseJson(
    request,
    z.object({
      service: z.enum(["trulyinbox", "bobwork"]),
      version: z.number().int().positive(),
      confirm: z.literal(true),
    }),
  );
  const account = await sqlOne<StoredMode>(
    `select email,truly_credential_id from app.gmail_accounts
    where id=$1 and deleted_at is null and version=$2 and (delivery_mode=$3 or stop_pending=$3)`,
    [id, value.version, value.service],
  );
  if (!account) throw new HttpError(409, "mode_changed", "Recharge la configuration de cette adresse.");
  let paused = false;
  try {
    if (value.service === "bobwork") paused = await pauseBobwork(account.email);
    else if (account.truly_credential_id) {
      const cred = await readCredential(account.truly_credential_id);
      if (cred.kind === "trulyinbox" && cred.label.toLowerCase() === account.email.toLowerCase()) {
        paused = await pauseTruly(
          { key: cred.secret, workspace: String(cred.metadata.workspace) },
          account.email,
          Number(cred.metadata.remoteId),
        );
      }
    }
  } catch {
    /* An ambiguous result requires owner confirmation in the provider console. */
  }
  if (!paused)
    throw new HttpError(
      409,
      "pause_unconfirmed",
      "Arrêt à confirmer directement chez le fournisseur. Vérifie la pause avant de cocher la case.",
    );
  return json({ paused: true });
}
