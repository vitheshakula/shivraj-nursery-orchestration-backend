-- SRN-IMP-11: database-level protection of ledger history. Additive: no row is read or changed.
--
-- A LedgerEntry is append-only. This trigger rejects every DELETE and every UPDATE except one: clearing
-- "createdBy" (and nothing else) from a user id to NULL. That single exception is what PostgreSQL itself performs
-- for the existing foreign key LedgerEntry_createdBy_fkey (ON DELETE SET NULL) when a User is deleted, so user
-- management keeps working and the audit trail loses only the user pointer.
--
-- Deliberately NOT permitted: the "sessionId" SET NULL action of LedgerEntry_sessionId_fkey. Nothing in the
-- application deletes sessions; a session that has ledger history can no longer be deleted, which is the
-- point (a charge must not be detached from its session).
--
-- Limits (see docs/production-runbook.md): row triggers do not fire for TRUNCATE; a superuser or the table owner
-- can ALTER TABLE ... DISABLE TRIGGER or set session_replication_role = replica. This is a guard against bugs and
-- accidents, not against a privileged database administrator.
--
-- Rollback: DROP TRIGGER "LedgerEntry_append_only" ON "LedgerEntry"; DROP FUNCTION "ledger_entry_append_only"();

CREATE FUNCTION "ledger_entry_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  probe "LedgerEntry";
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."createdBy" IS NOT NULL AND NEW."createdBy" IS NULL THEN
    probe := NEW;
    probe."createdBy" := OLD."createdBy";
    IF probe IS NOT DISTINCT FROM OLD THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'LedgerEntry is append-only: % is not allowed (only clearing "createdBy" is permitted)', TG_OP
    USING ERRCODE = 'restrict_violation',
          HINT = 'Record a PAYMENT_REVERSAL or SESSION_CHARGE_CORRECTION entry instead; see the emergency procedure in docs/production-runbook.md.';
END;
$$;

CREATE TRIGGER "LedgerEntry_append_only"
  BEFORE UPDATE OR DELETE ON "LedgerEntry"
  FOR EACH ROW EXECUTE FUNCTION "ledger_entry_append_only"();
