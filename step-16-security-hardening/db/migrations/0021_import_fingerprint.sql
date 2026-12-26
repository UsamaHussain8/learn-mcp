-- 0021: IMPORT FINGERPRINT (step 16). A short code worked out from a file's
-- order lines, so bulk_import_orders can tell the person when the same file
-- was imported before. It is a SHA-256 hash: it says whether two files hold the
-- same lines, and nothing about what they say.
--
-- NULL for imports made before this column existed. Not unique: importing a
-- file twice is allowed, once the person has read the warning.

ALTER TABLE imports ADD COLUMN fingerprint text CHECK (fingerprint ~ '^[0-9a-f]{64}$');

-- "Has this company imported this file before?"
CREATE INDEX imports_fingerprint ON imports (org_id, fingerprint) WHERE fingerprint IS NOT NULL;

-- Row-level security and the grants on imports (0013, 0019) cover it already.
