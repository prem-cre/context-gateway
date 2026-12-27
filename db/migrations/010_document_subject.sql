-- Knowledge tree, part 2: what a document belongs to, and where its text came from.
--   subject_id   the record it is attached to or about (a task for a task attachment), as a gateway identity
--   kind         what the document is (task_attachment, booking_form, sale_agreement, ...)
--   origin       file: text extracted from the stored file; record_fields: rendered from the fields the module keeps
--                for the document (used when the file store cannot be read); local_file: a file from a local folder
--   file_ref     where the file lives in the module's file store
ALTER TABLE core.document ADD COLUMN subject_id uuid;
ALTER TABLE core.document ADD COLUMN kind text;
ALTER TABLE core.document ADD COLUMN origin text NOT NULL DEFAULT 'file';
ALTER TABLE core.document ADD COLUMN file_ref text;
CREATE INDEX document_subject_idx ON core.document (tenant_id, subject_id);
