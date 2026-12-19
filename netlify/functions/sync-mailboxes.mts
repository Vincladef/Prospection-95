import { randomUUID } from "node:crypto";
import { IDLE_CHECK_INTERVAL, isQuotaFailure, workerGovernor } from "../lib/worker-idle.mts";
import type { Config, Context } from "@netlify/functions";
import { sqlOne, sqlQuery } from "../lib/db.mts";
import { fetchMailboxDelta } from "../lib/imap.mts";
import { recordMailboxMessages } from "../lib/mailbox-sync.mts";
import { workerFailure, workerResult } from "../lib/worker-response.mts";
import { recoverReplyContent } from "../lib/reply-content-recovery.mts";

interface ClaimedMailbox {
  account_id: string;
  email: string;
  credential_id: string;
  mailbox_name: string;
  uidvalidity: string | null;
  last_uid: number | null;
  recent_since: string;
}

async function claimMailbox(interactive: boolean, visited: string[]): Promise<ClaimedMailbox | null> {
  return sqlOne<ClaimedMailbox>(`
    with candidate as (
      select a.id as account_id, a.email, a.credential_id,
             box.mailbox_name,
             c.uidvalidity, c.last_uid,
             coalesce((select min(m.smtp_accepted_at) from app.email_messages m
               where m.sender_account_id = a.id and m.technical_confirmation),
               clock_timestamp() - interval '7 days') as recent_since
      from app.gmail_accounts a
      cross join (select case when $1::boolean then clock_timestamp() - interval '2 minutes'
        else date_bin(interval '${IDLE_CHECK_INTERVAL}', clock_timestamp(), '2000-01-01'::timestamptz)
        end as cutoff) window_start
      cross join lateral (
        select mailbox_name from (values ('INBOX'), ('__SENT__'), ('__LIVE_ALL__'), ('__LIVE_SENT__'), ('__UNIFIED_ALL__')) boxes(mailbox_name)
        where (boxes.mailbox_name in ('INBOX','__UNIFIED_ALL__') or a.role in ('sender','primary'))
          and (a.mail_provider='gmail' or boxes.mailbox_name not in ('__UNIFIED_ALL__','__LIVE_ALL__'))
      ) box
      left join app.imap_cursors c on c.account_id = a.id and c.mailbox_name = box.mailbox_name
      where a.deleted_at is null and a.status in ('active','suspended')
        and a.credential_id is not null
        and (c.last_attempt_at is null or c.last_attempt_at < clock_timestamp() - interval '2 minutes')
        and not ((a.id::text || ':' || box.mailbox_name) = any($2::text[]))
        -- A failed folder is retried in the next shared window, even if its
        -- history is incomplete. Authentication failures affect all folders.
        and (coalesce(c.consecutive_failures, 0) = 0 or c.last_attempt_at is null
          or c.last_attempt_at < window_start.cutoff)
        and not exists (select 1 from app.imap_cursors failed
          where failed.account_id = a.id and failed.last_error_code = 'imap_auth_failed'
            and failed.last_attempt_at >= window_start.cutoff)
        and (c.last_success_at is null or c.caught_up_at is null or c.last_success_at < window_start.cutoff)
      order by (box.mailbox_name='INBOX') desc, c.last_success_at nulls first, a.last_sync_at nulls first, a.created_at
      for update of a skip locked limit 1
    ), claimed as (
      insert into app.imap_cursors
        (account_id, mailbox_name, uidvalidity, last_uid, last_attempt_at)
      select account_id, mailbox_name, uidvalidity, coalesce(last_uid, 0), clock_timestamp()
      from candidate
      on conflict (account_id, mailbox_name) do update
        set last_attempt_at = clock_timestamp(), version = app.imap_cursors.version + 1
        where app.imap_cursors.last_attempt_at is null
           or app.imap_cursors.last_attempt_at < clock_timestamp() - interval '2 minutes'
      returning account_id, mailbox_name, uidvalidity::text, last_uid
    )
    select claimed.account_id::text, candidate.email, candidate.credential_id::text,
           claimed.mailbox_name, claimed.uidvalidity, claimed.last_uid, candidate.recent_since
    from claimed join candidate on candidate.account_id = claimed.account_id
      and candidate.mailbox_name = claimed.mailbox_name
  `, [interactive, [...visited]]);
}

async function syncOneMailbox(claimed: ClaimedMailbox) {
  const delta = await fetchMailboxDelta({
    email: claimed.email,
    credentialId: claimed.credential_id,
    cursor: { mailbox: claimed.mailbox_name, uidValidity: claimed.uidvalidity, lastUid: Number(claimed.last_uid ?? 0) },
    maxMessages: claimed.mailbox_name.startsWith("__LIVE_") ? 50 : 10,
    bootstrapSince: claimed.mailbox_name.startsWith("__LIVE_") ? new Date(claimed.recent_since) : undefined,
  });
  const recorded = await recordMailboxMessages({ id: claimed.account_id, email: claimed.email,
    credentialId: claimed.credential_id }, delta.messages,
    claimed.mailbox_name === "__SENT__" || claimed.mailbox_name === "__LIVE_SENT__");
  await sqlQuery(`
    with synced as (
      insert into app.imap_cursors
        (account_id, mailbox_name, uidvalidity, last_uid, last_success_at, last_attempt_at, consecutive_failures, caught_up_at)
      values ($1::uuid, $2, $3::bigint, $4::bigint, clock_timestamp(), clock_timestamp(), 0, case when $5 then clock_timestamp() else null end)
      on conflict (account_id, mailbox_name) do update set
        uidvalidity = excluded.uidvalidity,
        last_uid = case when app.imap_cursors.uidvalidity is distinct from excluded.uidvalidity
                        then excluded.last_uid else greatest(app.imap_cursors.last_uid, excluded.last_uid) end,
        last_success_at = clock_timestamp(), last_attempt_at = clock_timestamp(),
        last_error_code = null, consecutive_failures = 0,
        caught_up_at = case when $5 then clock_timestamp() else null end,
        version = app.imap_cursors.version + 1, updated_at = clock_timestamp()
      returning account_id
    )
    update app.gmail_accounts set last_sync_at = clock_timestamp(), last_error_code = (
      select last_error_code from app.imap_cursors where account_id = $1::uuid
        and mailbox_name <> $2 and consecutive_failures > 0 order by last_attempt_at desc limit 1
    ) where id in (select account_id from synced)
  `, [claimed.account_id, claimed.mailbox_name, delta.uidValidity, delta.lastUid, delta.hasMore === false]);
  return { fetched: delta.messages.length, recorded, hasMore: delta.hasMore !== false };
}

async function recordFailure(claimed: ClaimedMailbox, error: unknown) {
  const detail = error as { authenticationFailed?: boolean; code?: string; name?: string };
  const code = detail?.authenticationFailed ? "imap_auth_failed"
    : String(detail?.code ?? detail?.name ?? "imap_sync_failed").slice(0, 120);
  // Never advance the UID or mark an incomplete page as caught up.
  await sqlQuery(`
    with failed as (
      update app.imap_cursors set last_error_code = $3, consecutive_failures = consecutive_failures + 1,
        last_attempt_at = clock_timestamp(), updated_at = clock_timestamp()
      where account_id = $1::uuid and mailbox_name = $2 returning account_id
    )
    update app.gmail_accounts set last_error_code = $3, last_error_at = clock_timestamp()
      where id in (select account_id from failed)
  `, [claimed.account_id, claimed.mailbox_name, code]);
  return code;
}

export default async function syncMailboxes(_request: Request, _context: Context): Promise<Response> {
  const worker = `netlify-imap-${randomUUID()}`;
  if (!await workerGovernor.shouldRun("mailboxes")) return workerResult(worker, { ok: true, skipped: "idle" });
  const started = Date.now();
  try {
    const interactive = await workerGovernor.isInteractive();
    // The same incremental cursors are processed in a bounded batch. A quiet
    // account cannot postpone all the other accounts until the next idle probe.
    const recoveredReplies = await recoverReplyContent().catch(async error => {
      if (isQuotaFailure(error)) throw error;
      console.error("reply_content_recovery_failed", { worker });
      return 0;
    });
    // Retention is housekeeping, so one shared daily slot is sufficient.
    const utc = new Date();
    if (utc.getUTCHours() === 0 && await workerGovernor.claimRoutineWindow("mailboxes", 24 * 60 * 60_000)) {
      await sqlQuery(`delete from app.interaction_buckets where ctid in (
        select ctid from app.interaction_buckets where bucket_hour<clock_timestamp()-interval '90 days' limit 1000)`);
      await sqlQuery(`delete from app.reading_sessions where id in (
        select id from app.reading_sessions where started_at<clock_timestamp()-interval '90 days' limit 1000)`);
      await sqlQuery(`delete from app.open_contexts where ctid in (
        select ctid from app.open_contexts where bucket_hour<clock_timestamp()-interval '90 days' limit 1000)`);
    }
    const visited: string[] = [];
    let hasMore = recoveredReplies > 0;
    let fetched = 0;
    let recorded = 0;
    let exhausted = false;
    let failures = 0;
    let lastFailure: string | undefined;
    // Cover the 31 configured cursors in one quiet invocation when possible.
    const batchLimit = interactive ? 1 : 40;
    for (let index = 0; index < batchLimit && Date.now() - started < 150_000; index++) {
      const claimed = await claimMailbox(interactive, visited);
      if (!claimed) { exhausted = true; break; }
      visited.push(claimed.account_id + ":" + claimed.mailbox_name);
      try {
        const result = await syncOneMailbox(claimed);
        fetched += result.fetched;
        recorded += result.recorded;
        hasMore ||= result.hasMore;
      } catch (error) {
        if (isQuotaFailure(error)) throw error;
        lastFailure = await recordFailure(claimed, error);
        console.error("worker_mailbox_failed", { worker, code: lastFailure });
        failures++;
      }
    }
    // A page is not claimable until two minutes after its last write. Use
    // the first actual deadline across overlapping batches, including when
    // another invocation has already claimed the remaining work.
    let nextPageAt = 0;
    if (exhausted && !recoveredReplies) {
      const row = await sqlOne<{ next_page_at: string | null }>(`
        select min(c.last_attempt_at + interval '2 minutes') as next_page_at
        from app.imap_cursors c join app.gmail_accounts a on a.id = c.account_id
        where a.deleted_at is null and a.status in ('active','suspended') and a.credential_id is not null
          and c.caught_up_at is null and c.consecutive_failures = 0
          and c.last_attempt_at >= clock_timestamp() - interval '2 minutes'`);
      if (row?.next_page_at) nextPageAt = Date.parse(row.next_page_at);
    }
    const catchup = !exhausted || hasMore || !!nextPageAt;
    if (nextPageAt > Date.now() + 1_000) await workerGovernor.rest("mailboxes", nextPageAt);
    else if (catchup) await workerGovernor.keepActive("mailboxes");
    else await workerGovernor.rest("mailboxes");
    const summary = { claimed: visited.length, failures, fetched, recorded, recoveredReplies, catchup, interactive };
    console.info("worker_mailbox_sync", summary);
    return workerResult(worker, { ok: !failures, code: lastFailure, mailboxes: visited.length, ...summary });
  } catch (error) {
    if (isQuotaFailure(error)) await workerGovernor.quotaFailure("mailboxes", error);
    else await workerGovernor.rest("mailboxes");
    return workerFailure(worker, error);
  }
}

export const config: Config = { schedule: "* * * * *", background: true };
