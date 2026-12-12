-- SRN-IMP-10: read-only release-readiness checks. One SELECT, no writes. Run it with psql or any SQL console
-- against the database you are about to migrate (never run by this repository, never run against production by
-- an assistant). Complements exact_money_preflight.sql; run both. BLOCKER rows will make a migration abort or
-- cannot be safely migrated over; WARN rows need an owner decision. Zero rows beyond the INFO header is a pass.
--
-- Uses only columns that exist before the IMP-02 migrations, so it is valid on an old production schema.

SELECT 'INFO: database / server version' AS finding, current_database() || ' / ' || current_setting('server_version') AS detail, 0::bigint AS rows
UNION ALL
SELECT 'BLOCKER: migration history has an unfinished or rolled-back entry', migration_name, 1
FROM "_prisma_migrations" WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL
UNION ALL
SELECT 'INFO: applied migrations', 'count', count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
UNION ALL
-- Needed before the unique partial index "Session_vendorId_active_key" (20261212000100) can be created.
SELECT 'BLOCKER: vendor with more than one ACTIVE session', "vendorId"::text, count(*)
FROM "Session" WHERE "status" = 'ACTIVE' GROUP BY "vendorId" HAVING count(*) > 1
UNION ALL
-- Needed before the unique partial index on one SESSION_DUE per session can be created.
SELECT 'BLOCKER: session with more than one SESSION_DUE ledger entry', "sessionId"::text, count(*)
FROM "LedgerEntry" WHERE "type" = 'SESSION_DUE' AND "sessionId" IS NOT NULL GROUP BY "sessionId" HAVING count(*) > 1
UNION ALL
SELECT 'WARN: vendor balance differs from the signed ledger sum (reported, never repaired)', v."id"::text, 1
FROM "Vendor" v
LEFT JOIN (SELECT "vendorId", sum("amount") AS s FROM "LedgerEntry" GROUP BY "vendorId") l ON l."vendorId" = v."id"
WHERE abs(v."balance"::numeric - coalesce(l.s, 0)::numeric) > 0.005
UNION ALL
SELECT 'WARN: CLOSED session with no SESSION_DUE charge (history is never fabricated)', s."id"::text, 1
FROM "Session" s
WHERE s."status" = 'CLOSED' AND NOT EXISTS (SELECT 1 FROM "LedgerEntry" l WHERE l."sessionId" = s."id" AND l."type" = 'SESSION_DUE')
UNION ALL
SELECT 'WARN: ACTIVE session holding issued items (issue prices are unknown after migration; settle with the vendor first)', s."id"::text, count(i.*)
FROM "Session" s JOIN "IssueItem" i ON i."sessionId" = s."id"
WHERE s."status" = 'ACTIVE' GROUP BY s."id"
ORDER BY 1, 2;
