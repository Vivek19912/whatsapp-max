-- ============================================================
-- message_templates.header_filename: template-level document name
--
-- Why this exists:
--   DOCUMENT-header templates need a recipient-visible file name
--   (e.g. "Company_Profile.pdf") on every send. Previously the send
--   UI asked for it on every delivery; now it is configured ONCE in
--   the New/Edit Message Template dialog and saved against the
--   template, then resolved automatically by the send builder.
--
--   This column is LOCAL metadata only:
--     - never included in Meta's template-creation payload
--       (buildMetaTemplatePayload ignores it by construction),
--     - preserved verbatim by "Sync from Meta" (the sync upsert
--       never writes this column),
--     - NULL for all pre-existing rows (no backfill — the send
--       builder falls back to the media URL basename with generated
--       storage prefixes stripped, and the edit dialog lets the user
--       set a permanent name without re-uploading).
--
--   Additive + idempotent — safe to re-run. No deletes, no updates
--   to existing rows, no new constraints.
-- ============================================================

ALTER TABLE message_templates
  ADD COLUMN IF NOT EXISTS header_filename TEXT;
