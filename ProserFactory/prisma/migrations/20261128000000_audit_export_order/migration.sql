-- The transaction that wrote each audit row, so the suite audit export can
-- page in an order no later commit can fall behind. A stable default: rows
-- that exist already take this migration's transaction ID, without a rewrite.
ALTER TABLE "audit_log" ADD COLUMN "xact_id" XID8 DEFAULT pg_current_xact_id();

CREATE INDEX "idx_audit_log_export" ON "audit_log"("xact_id", "id");
