# Production runbook (SRN-IMP-10)

Owner-operated. Nothing in this repository connects to production, runs a production migration, schedules a job,
or uploads a backup. Every command below is run by a person, on purpose, with the real values supplied at that
moment. Items marked **UNVERIFIED** are facts about live infrastructure that this repository cannot establish.

## 1. What is and is not known

| Question | Status |
|---|---|
| Live API origin | **UNVERIFIED.** `wrangler.jsonc` routes `api.shivrajnursery.com` to the Worker + Container; older documents say Render. Both may exist. |
| Is Render still serving traffic | **UNVERIFIED.** |
| Production `JWT_SECRET` strength | **UNVERIFIED.** The server now refuses to start in production with a weak one (section 6), but nobody has checked the stored value. |
| R2 bucket CORS | **UNVERIFIED** (section 9). |
| Production migration status | **UNVERIFIED** (section 3 step 2). |
| Production backups | **UNVERIFIED.** Treat as none until section 5 has been done once and a restore drill passed. |
| Verified here | Node 22 build and default tests, PostgreSQL 17 migrations and the 208-test database suite (also under Node 22, 208/208), the Docker image, the deploy guards, backup and restore on a disposable database. |

### Owner checklist: establish the unknowns (read-only; no values need to be pasted anywhere)

1. **Origin.** `curl -sI https://api.shivrajnursery.com/api/health` and read the `server`/`cf-ray`/`x-render-*`
   response headers. In the Cloudflare dashboard open DNS for `api.shivrajnursery.com`: a Worker custom domain has no
   DNS target; a CNAME to `onrender.com` means Render. In the Render dashboard, check whether a service still exists
   and whether its `*.onrender.com` address answers directly.
2. **Secrets.** Where each production value is stored (Worker secrets, Render environment). Confirm
   `JWT_SECRET` has at least 32 random characters: `wrangler secret list` shows names only; to test strength,
   regenerate with `openssl rand -hex 32` and rotate if you cannot recall how it was made (rotating signs everyone out).
3. **Neon.** Project `nursery-system`, default branch `production`. Confirm which branch the live service's
   `DATABASE_URL` points at (the endpoint host name identifies the branch). Note the restore window shown for the project.
4. **R2.** Complete section 9.
5. **Backups.** Do section 5 once, end to end.

## 2. Release pipeline

CI (`.github/workflows/ci.yml`) runs two jobs on every push: build, worker typecheck, the default tests and `npm
audit`; and a second job that provisions the same guarded disposable PostgreSQL 17 container the local harness uses,
applies all migrations to the empty database, and runs the database suite. Production credentials are never given to
CI. `npm run lint` is not run: it has `--fix` and there is no ESLint configuration, so it cannot report anything.

Releasing is done with `scripts/deploy.mjs` from a clean tree on an already committed revision:

```
node scripts/deploy.mjs check                       # verifies guards only; contacts nothing
node scripts/deploy.mjs migrate --confirm=production:shivraj-nursery-api --confirm-migrate=<database host>
node scripts/deploy.mjs release --confirm=production:shivraj-nursery-api
```

* It refuses to continue on a dirty or unreadable working tree, a Worker name or route that is not the expected
  `shivraj-nursery-api` / `api.shivrajnursery.com`, a missing or non-PostgreSQL `DATABASE_URL`, a `localhost` or
  `nursery_test_` database, or a weak `JWT_SECRET`. A missing `--confirm` stops it **before** the secrets file is read.
* `release` builds, typechecks, runs the default tests, checks `prisma migrate status`, and only then runs `wrangler deploy`.
  It never applies migrations. `migrate` is a separate command that also needs `--confirm-migrate=<host>` and
  re-checks status afterwards. Every failure exits non-zero.
* **What `release` does and does not guarantee.** It runs the *default* suite (`npm test`), in which the database tests
  are skipped. It does **not** run the real-PostgreSQL suite and does not check CI. The database suite is guaranteed only by the CI
  `database` job (or by running `npm run test:db` through `scripts/test-db`) on the same commit. Before releasing, confirm the
  CI run for that exact commit is green; the script cannot verify that. The CI job has not yet run on GitHub.
* The guards are exercised by `test/deploy-guard.test.js`, including a subprocess run that must refuse without
  reading secrets. They have not been run against production.

## 3. Production migration (expand, verify, release)

Never run these steps from an assistant. Order matters.

1. **Freeze writes.** Tell staff to stop using the operations app, and put the API into maintenance (or
   stop the service) so no session, issue, return or payment is written while you work. The business is small enough
   that a short quiet window is realistic; do it outside opening hours.
2. **Confirm identity and state** (read-only, in `psql` or the Neon SQL editor, against the intended branch):
   `SELECT current_database(), inet_server_addr(), current_setting('server_version');`, then
   `node scripts/deploy.mjs check` and `npx prisma migrate status` with the production `DATABASE_URL` in your shell
   only. Expect version 17 and an exact list of pending migrations. Anything unexpected: stop.
3. **Take and verify a backup** (section 5). Do not continue until `verify` and a `restore-test` have passed on that file.
   A Neon branch or restore point taken now is an additional convenience, not the backup.
4. **Run both preflight scripts**, read-only:
   `prisma/preflight/exact_money_preflight.sql` (monetary values, sub-cent values, balance vs ledger, unpriced active
   sessions) and `prisma/preflight/release_readiness.sql` (unfinished migrations, duplicate ACTIVE sessions, duplicate
   `SESSION_DUE`, closed sessions without a charge, active sessions holding issued items). Any `BLOCKER` row means the
   migration would abort or fail to create its index: stop and resolve with the owner. `WARN`/`INFO` rows are owner
   decisions; never "repair" history to make a check quiet. Record the output outside the repository.
5. **Unpriced active sessions.** If a session is open with items issued before the exact-money migration, those issue
   rows will carry an unknown price. Settle or close those sessions before migrating.
6. **Apply:** `node scripts/deploy.mjs migrate --confirm=... --confirm-migrate=...`. Prisma applies each migration in
   its own transaction; a failure leaves the previous state and a failed entry in `_prisma_migrations`.
7. **Verify before releasing code:** `npx prisma migrate status` reports up to date; re-run
   `release_readiness.sql`; compare vendor balances to the ledger on a few vendors by hand.
8. **Release code** with `deploy.mjs release`, then check `GET /api/health` (liveness) and `GET /api/health/ready`
   (returns 200 only when the database answers). Lift the freeze only after both pass and one real login works.

### Recovery

* **Migration failed part-way.** Do not edit `_prisma_migrations` by hand. Read the error. If the failed migration
  left no change (transaction rolled back), fix the cause and re-run. If you cannot tell what state the database is in,
  restore: create an empty database or Neon branch, `restore` from the verified backup, and repoint `DATABASE_URL`.
* **Bad data discovered after release.** Roll the Worker back to the previous version (`wrangler rollback`; the migrations
  here are additive, and the older code ignores new columns, except the exact-money change, so restore is the
  safe route if money values look wrong). Restore from the section 5 backup into a new database and compare
  before switching anything.
* Enum values cannot be removed from PostgreSQL; unused values are harmless.

## 4. Documented limits of the current design

* Provider history (Neon restore windows, branch points) lives with the same provider and the same credentials as
  the database. It is not an independent backup.
* There is no scheduler: nothing runs a backup unless you do.

## 5. Backup and recovery (owner-operated)

`scripts/backup/pg-backup.mjs` makes a logical backup (`pg_dump --format=custom --schema=public`) inside the pinned
`postgres:17` image, so the PostgreSQL client version always matches the server. Docker is needed on the machine you run it from.

* The dump is **encrypted while it streams** (AES-256-GCM); no plaintext dump is written to disk. A manifest records
  size, SHA-256 and time. No credentials are written anywhere or printed.
* It reads only `BACKUP_DATABASE_URL` and `BACKUP_ENCRYPTION_KEY` from the environment of that one command.

```
# once: make a key and store it in a password manager, SEPARATELY from the backups
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# take a backup (shell session only; the URL is the direct, non-pooled Neon connection string)
export BACKUP_DATABASE_URL='postgresql://...'   BACKUP_ENCRYPTION_KEY='<64 hex>'
node scripts/backup/pg-backup.mjs dump --out ../backups --confirm-host=<database host>

# prove it is readable and unaltered
node scripts/backup/pg-backup.mjs verify --file ../backups/<file>.dump.enc
```

`--confirm-host` must equal the URL's host, so a stale shell variable cannot back up the wrong server. A failed dump
deletes its partial output and exits non-zero. `dump` verifies the file it just wrote before reporting success.

**Restore drill (do this before trusting the backups, then every quarter).** `restore-test` restores only into the
disposable test database that `scripts/test-db` provisions and `test-support/test-db.js` verifies (container label,
token, port, image); it refuses anything else. That proves the file restores. To restore for real, create an empty
Neon branch or database, use `pg_restore --clean --if-exists --no-owner --dbname=<new database>` in the same image
after decrypting, run `prisma migrate status`, compare row counts and vendor balances with the source, and only then
repoint the application.

**Policy to adopt (owner decision; none of this is automated):**

| | |
|---|---|
| Frequency | A backup before every migration or release, plus at least weekly. |
| Retention | Keep daily for 14 days, weekly for 12 weeks, and keep one backup per month **indefinitely**: the business wants historical sales and ledger data for analysis after about a year. |
| Where | At least two places that do not share the production credentials: an encrypted external drive and a private cloud folder you control. The key is stored in a third place. Uploading is a manual step by the owner. |
| Protection from deletion | Keep the monthly files read-only or in a bucket/folder with versioning or object lock; a backup that the same login can delete is not protected. |
| Test | `verify` on every backup; `restore-test` quarterly. |

## 6. Production configuration

With `NODE_ENV=production` the server refuses to start (exit 1, a message naming each problem, never a value) unless:

| Setting | Rule |
|---|---|
| `DATABASE_URL` | present, `postgresql://`, not a `nursery_test_*` database |
| `JWT_SECRET` | at least 32 characters and 10 distinct characters; tokens are HS256 only |
| `CORS_ORIGINS` | explicit `https://` origins, no wildcard, path or localhost |
| `CLIENT_IP_SOURCE` | `socket` (default) or `cf-connecting-ip` |
| `TRUST_PROXY_HOPS` | integer 0-5 |
| `IDEMPOTENCY_REQUIRE_REQUEST_ID` | `true` or `false`. **Leave it unset/false** until the mobile app sends request ids. |

Media storage variables are validated when media is first used, not at start-up, so a missing R2 setting breaks media
endpoints only.

**Client IP: pick the row that matches the real architecture** (the owner must confirm which; section 1):

| Architecture | Setting |
|---|---|
| (a) Cloudflare Worker + Container. The container has no public address. | `CLIENT_IP_SOURCE=cf-connecting-ip` (already set by `worker/index.ts`). |
| (b) An origin that browsers or attackers can reach directly (for example Render, or any reachable address). | Do not trust `CF-Connecting-IP`. Use `socket` and set `TRUST_PROXY_HOPS` to the measured number of proxies (Render: usually 1), or first restrict the origin to Cloudflare (authenticated origin pulls, allowlist, or origin secret) and then use `cf-connecting-ip`. Without either, all users share one login-throttle bucket. |

Login throttling is held in memory per instance, so it resets on restart; the Worker config runs a single instance.

## 7. Health and shutdown

* `GET /api/health` is liveness: always `{status:"ok"}`, never touches the database. The Worker ping and the image
  `HEALTHCHECK` use it, so a database outage does not restart the container.
* `GET /api/health/ready` is readiness: runs `SELECT 1` with a 2 s deadline, returns 200 `ready` or 503
  `Service not ready` with no detail. It does not call R2 (storage is checked by the section 9 procedure, never on each probe).
  Neither response contains infrastructure identifiers. Point uptime monitors at `/ready` if you want to know when the
  database is unreachable, and at `/health` to know the process is up.
* `SIGTERM` closes the HTTP server and the Prisma connection ("Database connection closed" in the log). Verified in a
  container: `docker stop` exits 0 immediately. Start-up failures log one `Startup failed:` line (URLs masked) and exit 1.
* Each request carries `x-correlation-id` and is logged with it; unexpected errors are logged server-side and
  returned generically.

## 8. Ledger immutability: deferred to SRN-IMP-11 (needs an owner decision)

Proposed: a `BEFORE UPDATE OR DELETE` row trigger on `LedgerEntry` raising an exception, so history cannot be changed
by any code path. What was checked:

* No application code updates or deletes ledger rows; reversals and corrections append rows (verified by search in IMP-08).
* `TRUNCATE` is not affected by row triggers, so the test harness `reset()` keeps working.
* `pg_restore` inserts rows, so restores work.
* **Conflict:** `LedgerEntry.createdBy` references `User` with `ON DELETE SET NULL`. Deleting a user issues an UPDATE on
  their ledger rows, which a naive trigger would block. The design must allow exactly "`createdBy` becomes NULL" and nothing else.
* **Recovery implication:** once installed, fixing a wrongly entered row needs the maintenance path: a documented
  superuser procedure that disables the trigger in a transaction (`ALTER TABLE ... DISABLE TRIGGER`), after a backup, with
  the change itself recorded. The owner must accept that this is how mistakes are fixed.

Not installed in this change. No ledger rows were rewritten.

## 9. R2 media

Owner-operated verification; nothing here touches the live bucket from this repository. Use a throwaway test object
and delete it afterwards.

| Check | How |
|---|---|
| Credentials and permissions | The API token is scoped to this one bucket with Object Read & Write. It must not be an account-wide admin token. |
| `HeadObject` and ranged `GetObject` | `aws s3api head-object` and `get-object --range bytes=0-99` (endpoint `https://<account>.r2.cloudflarestorage.com`, `--region auto`) on a test key. Both are used to validate an upload before it is published. |
| Presigned PUT | Request an upload through the admin API, then `curl -X PUT` the returned URL with the **same** `Content-Type` and the exact byte count. |
| `Content-Type` and `ContentLength` | A PUT with a different type, or a different size, must be rejected. If it succeeds, the signature is not binding that header: report it before going live. |
| CORS | The bucket CORS rule allows only the admin site origin, method `PUT` (and `GET`/`HEAD` if images load from the bucket directly), and the `Content-Type` header. No `*` origin. A browser upload from the admin site must succeed; the same from another origin must fail. |
| Finalize | After upload, call the media completion endpoint; the file becomes retrievable at its public URL. |
| Unreferenced media | Deleting media that is not used by any gallery item, product, plant or hero slide removes the object; media that is in use must refuse deletion. |
| Failed uploads | An abandoned upload leaves an object that was never finalized. These are **not** removed automatically. Do not add a bucket-wide expiry rule: it would also delete published media. If cleanup is needed, list objects under the pending-upload prefix older than a week, compare against the database, and delete by hand. |
| Image retrieval | Open a public image URL in a private window. |

## 10. Reporting back

When you have run the checklists, record the answers (origin, Render yes/no, Neon branch used, R2 results, first backup
and restore drill date) in this file under section 1, replacing each **UNVERIFIED**.
