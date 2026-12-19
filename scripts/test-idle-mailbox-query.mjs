import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { IDLE_CHECK_INTERVAL } from "../netlify/lib/worker-idle.mts";

// This database is a disposable CI service, never a Neon URL or a production login.
function sql(input) {
  const result = spawnSync("psql", ["--no-psqlrc", "--quiet", "--tuples-only", "--csv", "--set", "ON_ERROR_STOP=1"], {
    input, encoding: "utf8",
    env: { ...process.env, PGHOST: "127.0.0.1", PGPORT: "5432", PGDATABASE: "neon_idle_fixture", PGUSER: "postgres", PGPASSWORD: "fixture" },
  });
  if (result.status !== 0) throw new Error(result.stderr || "Fixture PostgreSQL command failed");
  return result.stdout.trim().split("\n").filter(Boolean);
}
const source = readFileSync("netlify/functions/sync-mailboxes.mts", "utf8");
const match = source.match(/return sqlOne<ClaimedMailbox>\(\x60([\s\S]*?)\x60, \[interactive, \[\.\.\.visited\]\]\);/);
assert.ok(match, "Must exercise the current claimMailbox SQL");
const claim = (interactive, visited = []) => {
  const array = visited.map(value => "'" + value.replaceAll("'", "''") + "'").join(",");
  const query = match[1].replace("${IDLE_CHECK_INTERVAL}", IDLE_CHECK_INTERVAL)
    .replaceAll("clock_timestamp()", "app.fixture_clock()")
    .replaceAll("$1", interactive ? "true" : "false").replaceAll("$2", "ARRAY[" + array + "]::text[]");
  return sql(query + ";");
};
const a = "00000000-0000-4000-8000-000000000001";
const b = "00000000-0000-4000-8000-000000000002";
sql(`
  create schema app;
  create function app.fixture_clock() returns timestamptz language sql immutable
    as $$ select '2026-11-19T08:10:00Z'::timestamptz $$;
  create table app.gmail_accounts (
    id uuid primary key, email text, credential_id uuid, role text, status text, mail_provider text default 'gmail',
    deleted_at timestamptz, paused_at timestamptz, daily_limit integer not null default 10,
    last_sync_at timestamptz, last_error_code text, last_error_at timestamptz, created_at timestamptz default app.fixture_clock()
  );
  create table app.email_messages (sender_account_id uuid, smtp_accepted_at timestamptz, technical_confirmation boolean);
  create table app.imap_cursors (
    account_id uuid references app.gmail_accounts(id), mailbox_name text,
    uidvalidity bigint, last_uid bigint, last_attempt_at timestamptz,
    last_error_code text, consecutive_failures integer not null default 0, updated_at timestamptz,
    last_success_at timestamptz, caught_up_at timestamptz, version integer default 1,
    primary key(account_id, mailbox_name)
  );
  insert into app.gmail_accounts(id,email,credential_id,role,status,created_at)
    values ('${a}','one@example.invalid','${a}','sender','active',app.fixture_clock()-interval '2 days'),
           ('${b}','two@example.invalid','${b}','sender','active',app.fixture_clock()-interval '1 day');
`);
let rows = claim(false);
assert.equal(rows.length, 1);
assert.ok(rows[0].startsWith(a + ","));
assert.equal(rows[0].split(",")[3], "INBOX");
rows = claim(false, [a + ":INBOX"]);
assert.equal(rows.length, 1);
assert.ok(rows[0].startsWith(b + ","), "An empty first inbox must not hide another account");

sql(`
  delete from app.imap_cursors;
  insert into app.imap_cursors(account_id,mailbox_name,last_uid,last_attempt_at,last_success_at,caught_up_at)
    select a.id,box.name,1,app.fixture_clock()-interval '3 minutes',
      app.fixture_clock()-interval '3 minutes',app.fixture_clock()-interval '3 minutes'
    from app.gmail_accounts a cross join
      (values('INBOX'),('__SENT__'),('__LIVE_ALL__'),('__LIVE_SENT__'),('__UNIFIED_ALL__')) box(name);
`);
assert.deepEqual(claim(false), [], "A caught-up cursor from this idle window must stay idle");
assert.equal(claim(true).length, 1, "Interactive use retains the two-minute refresh eligibility");

sql(`
  update app.imap_cursors set last_success_at=app.fixture_clock()-interval '1 minute',
    last_attempt_at=app.fixture_clock()-interval '3 minutes',caught_up_at=app.fixture_clock();
  update app.imap_cursors set caught_up_at=null where account_id='${b}' and mailbox_name='INBOX';
`);
rows = claim(false);
assert.equal(rows.length, 1);
assert.ok(rows[0].startsWith(b + ","), "An incomplete cursor must continue within the same window");
assert.deepEqual(claim(false), [], "A just-claimed cursor retains its cooldown");
// Replay a broken sender alongside healthy folders, including a fresh worker
// with an empty visited list and a lost Netlify idle hint.
const writeCursor = (name, args) => {
  const block = source.split("async function " + name + "(")[1].split("await sqlQuery(`")[1].split("`")[0];
  sql(block.replaceAll("clock_timestamp()", "app.fixture_clock()")
    .replace(/\$(\d+)/g, (_, n) => args[Number(n) - 1]) + ";");
};
sql(`update app.imap_cursors set last_attempt_at=app.fixture_clock()-interval '4 minutes',
  last_success_at=app.fixture_clock()-interval '1 hour', caught_up_at=null, last_uid=42`);
assert.ok(claim(false)[0].startsWith(a + ","));
writeCursor("recordFailure", ["'" + a + "'", "'INBOX'", "'imap_auth_failed'"]);
sql(`update app.imap_cursors set last_attempt_at=app.fixture_clock()-interval '3 minutes'
  where account_id='${a}' and mailbox_name='INBOX'`);
assert.deepEqual(sql(`select last_uid,consecutive_failures from app.imap_cursors
  where account_id='${a}' and mailbox_name='INBOX'`), ["42,1"]);
for (let i=0; i<5; i++) {
  const row = claim(false)[0].split(",");
  assert.equal(row[0], b, "Auth failure must isolate one sender only");
  writeCursor("syncOneMailbox", ["'" + b + "'", "'" + row[3] + "'", "1", "43", "true"]);
}
assert.deepEqual(claim(false), [], "No repeat login for any folder in this window");
assert.ok(claim(true)[0].startsWith(a + ","), "Interactive recovery after the cooldown");
sql(`update app.imap_cursors set last_attempt_at=app.fixture_clock()-interval '15 minutes'
  where account_id='${a}'`);
assert.ok(claim(false)[0].startsWith(a + ","), "A new half-hour must retry automatically");
writeCursor("recordFailure", ["'" + a + "'", "'INBOX'", "'ECONNRESET'"]);
sql(`update app.imap_cursors set last_attempt_at=app.fixture_clock()-interval '3 minutes'
  where account_id='${a}' and mailbox_name='INBOX'`);
assert.notEqual(claim(false)[0].split(",")[3], "INBOX", "A folder error leaves other folders available");
writeCursor("syncOneMailbox", ["'" + a + "'", "'INBOX'", "1", "44", "true"]);
assert.deepEqual(sql(`select last_uid,consecutive_failures,last_error_code from app.imap_cursors
  where account_id='${a}' and mailbox_name='INBOX'`), ["44,0,"]);
const nextPageSql = source.match(/sqlOne<\{ next_page_at:[^>]+>\(`([\s\S]*?)`\)/)[1];
const nextPage = () => sql(nextPageSql.replaceAll("clock_timestamp()", "app.fixture_clock()") + ";");
sql(`update app.imap_cursors set caught_up_at=null, last_attempt_at=app.fixture_clock()-interval '30 seconds';
  update app.imap_cursors set last_attempt_at=app.fixture_clock()-interval '90 seconds' where account_id='${b}';
  update app.imap_cursors set consecutive_failures=1,last_attempt_at=app.fixture_clock()-interval '110 seconds'
    where mailbox_name='INBOX'`);
assert.equal(new Date(nextPage()[0]).toISOString(), "2026-11-19T08:10:30.000Z", "First unblocked page, excluding failures");
sql("update app.imap_cursors set caught_up_at=app.fixture_clock() where consecutive_failures=0;");
assert.deepEqual(nextPage(), [], "Failed folders alone must not trigger early wakeups");
console.log("PostgreSQL 17 mailbox claims: multiple accounts, idle suppression, interactive refresh, history catch-up and cooldown passed");

const dispatchSource = readFileSync("netlify/functions/dispatch-outbox.mts", "utf8");
const dispatchMatch = dispatchSource.match(/async function dispatchHint[\s\S]*?sqlOne<[^>]+>\(\x60([\s\S]*?)\x60\)/);
assert.ok(dispatchMatch, "Must exercise the current dispatch hint SQL");
const hint = () => sql(dispatchMatch[1].replaceAll("clock_timestamp()", "app.fixture_clock()") + ";")[0].split(",");
sql(`
  create table app.outbox_jobs(
    status text, due_at timestamptz, lease_expires_at timestamptz,
    account_id uuid default '${a}', attempt_count integer default 0,
    max_attempts integer default 3, precommit_abort_count integer default 0
  );
  create table app.settings(singleton boolean, outbound_enabled boolean, emergency_stop boolean);
  insert into app.settings values (true,true,false);
  create function app.account_volume_limit(uuid) returns integer language sql stable
    as $$ select daily_limit from app.gmail_accounts where id=$1 $$;
`);
assert.deepEqual(hint(), ["f", ""]);
sql("insert into app.outbox_jobs (status,due_at,lease_expires_at) values ('scheduled','2026-11-19T08:12:00Z',null);");
assert.equal(hint()[0], "f");
assert.equal(new Date(hint()[1]).toISOString(), "2026-11-19T08:12:00.000Z");
sql("insert into app.outbox_jobs (status,due_at,lease_expires_at) values ('running','2026-11-19T08:00:00Z','2026-11-19T08:15:00Z');");
assert.equal(hint()[0], "f", "A current SMTP lease is not a retry opportunity");
sql("update app.outbox_jobs set lease_expires_at='2026-11-19T08:09:00Z' where status='running';");
assert.equal(hint()[0], "t", "Expired leases must reach the existing guarded recovery");
sql("update app.outbox_jobs set status='uncertain' where status='running';");
assert.equal(hint()[0], "f", "An uncertain SMTP result is never made retryable by this hint");
sql("insert into app.outbox_jobs (status,due_at,lease_expires_at) values ('pending','2026-11-19T08:05:00Z',null);");
assert.equal(hint()[0], "t");
sql(`update app.gmail_accounts set daily_limit=0 where id='${a}';`);
assert.deepEqual(hint(), ["f", ""], "An effective volume of zero must not keep the SMTP worker active");
sql("update app.outbox_jobs set status='running',lease_expires_at=app.fixture_clock()-interval '1 minute' where status='pending';");
assert.equal(hint()[0], "t", "An expired running job still needs reconciliation at a zero limit");
sql(`update app.gmail_accounts set daily_limit=10,paused_at=app.fixture_clock() where id='${a}';
  update app.outbox_jobs set status='pending' where status='running';`);
assert.deepEqual(hint(), ["f", ""], "Paused accounts must not advertise due sends");
sql(`update app.gmail_accounts set paused_at=null where id='${a}'; update app.settings set emergency_stop=true;`);
assert.deepEqual(hint(), ["f", ""], "Emergency stop suppresses send attempts");
sql("update app.settings set emergency_stop=false; update app.outbox_jobs set attempt_count=max_attempts where status='pending';");
assert.equal(hint()[0], "f", "Exhausted jobs must not advertise due sends");
console.log("PostgreSQL 17 dispatch hints: due dates, lease recovery, pauses, exhausted jobs and zero budget passed");

const unifiedSource = readFileSync("netlify/lib/unified-mailbox-sync.mts", "utf8");
const unifiedMatch = unifiedSource.match(/export async function refreshMailboxThread[\s\S]*?sqlOne<[^>]+>\(\x60([\s\S]*?)\x60,\[interactive,allowRoutine\]\)/);
assert.ok(unifiedMatch, "Must exercise the current unified thread claim SQL");
const { prospectionMailboxScope } = await import("../netlify/lib/mailbox-scope.mts");
function claimThread(interactive, allowRoutine = true) {
  return sql(unifiedMatch[1].replace("${prospectionMailboxScope}", prospectionMailboxScope)
    .replaceAll("clock_timestamp()", "app.fixture_clock()")
    .replace("$1", interactive ? "true" : "false").replace("$2", allowRoutine ? "true" : "false") + ";").map(row => {
    const [id, , priority] = row.split(",");
    return [id, priority];
  });
}
sql(`
  alter table app.email_messages add column id uuid, add column conversation_id uuid, add column mailbox_thread_id uuid,
    add column direction text, add column kind text, add column source text;
  alter table app.outbox_jobs add column message_id uuid, add column conversation_id uuid,
    add column job_kind text;
  create table app.mailbox_threads (
    id uuid primary key, conversation_id uuid, account_id uuid, history_complete boolean not null,
    refresh_requested_at timestamptz, refresh_attempt_at timestamptz, last_synced_at timestamptz,
    last_message_at timestamptz, sync_lease_expires_at timestamptz, sync_lease_token uuid
  );
  create table app.mailbox_sync_jobs (thread_id uuid, status text);
  insert into app.mailbox_threads (id, conversation_id, account_id, history_complete, last_synced_at)
    values ('${a}', '${a}', '${a}', true, app.fixture_clock()-interval '6 minutes'),
           ('${b}', '${b}', '${a}', true, app.fixture_clock()-interval '20 minutes');
  insert into app.email_messages
    (id, conversation_id, mailbox_thread_id, sender_account_id, direction, kind, source, technical_confirmation)
    select id, id, id, account_id, 'outbound', 'prospection', 'application', true from app.mailbox_threads;
  insert into app.outbox_jobs (message_id, conversation_id, account_id, job_kind, status)
    select id, id, account_id, 'prospection', 'completed' from app.mailbox_threads;
`);
assert.deepEqual(claimThread(false, false), [], "Other invocations cannot claim routine threads in the same window");
assert.deepEqual(claimThread(false), [[b, "f"]], "Routine threads last synced in the hour wait for the next window");
assert.deepEqual(claimThread(false), [], "The current claim is still leased");
assert.deepEqual(claimThread(true), [[a, "f"]], "Interactive use retains the five-minute refresh eligibility");

sql(`
  update app.mailbox_threads set sync_lease_expires_at=null,refresh_attempt_at=null;
  update app.mailbox_threads set refresh_requested_at=app.fixture_clock() where id='${a}';
`);
assert.deepEqual(claimThread(false, false), [[a, "t"]], "An explicit refresh can run without the routine window and with no previous attempt");

sql(`
  update app.mailbox_threads set sync_lease_expires_at=null,refresh_attempt_at=app.fixture_clock()-interval '3 minutes',
    refresh_requested_at=null,last_synced_at=app.fixture_clock()-interval '1 minute',history_complete=false where id='${a}';
  insert into app.mailbox_sync_jobs values ('${a}', 'pending');
`);
assert.deepEqual(claimThread(false), [[b, "f"]], "A pending mailbox job retains priority over refresh for its thread");
sql("delete from app.mailbox_sync_jobs;");
assert.deepEqual(claimThread(false, false), [[a, "t"]], "An incomplete history can continue without the routine window");
console.log("PostgreSQL 17 unified claims: quiet window, interactive refresh, manual request, leases and history priority passed");
