-- 0009: SEARCH BY MEANING. pgvector, the sales policies as passages, and a
-- plain description for every product (book lessons 19.13 to 19.16).
--
-- An embeddings model (bge-m3 on Workers AI) turns a text into 1,024 numbers,
-- so texts with similar meaning get similar numbers. pgvector stores them in
-- a vector(1024) column and finds the nearest with <=> (cosine distance).
-- The passages live here, in the same database, under the same forced
-- row-level security as every business table: search by meaning adds no new
-- way for one company to see another's documents, and there is no separate
-- vector database holding a second copy of every company's data.
--
-- Like every migration, this runs on every tenant database (the shared one
-- and each dedicated one) through scripts/migrate.ts, as the owner.

-- pgvector is available on every Neon plan. Each database needs it once.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document a company has, such as its discount rules.
CREATE TABLE policy_documents (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  -- A short slug the passages and citations use, such as 'discounts'.
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  title       text        NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 120),
  -- The file a person opens to check a citation, such as 'discounts.md'.
  file        text        NOT NULL CHECK (file ~ '^[a-z0-9][a-z0-9-]{0,39}\.md$'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- Who loaded this version (a Better Auth user ID, or 'npm run embed').
  updated_by  text        NOT NULL,
  PRIMARY KEY (org_id, document_id)
);

-- One row per passage: one numbered rule, because a rule is what an answer
-- cites. The company and the embedding sit on the same row. The book measured
-- a layout with embeddings in their own table returning 3 of 5 requested
-- passages for a company, and this layout 5 of 5 (lesson 19.13).
CREATE TABLE policy_passages (
  org_id          text         NOT NULL,
  document_id     text         NOT NULL,
  -- The line in the file, counting the title, owner and blank lines, so a
  -- citation points at exactly the line a person will find.
  line            integer      NOT NULL CHECK (line > 0),
  content         text         NOT NULL CHECK (btrim(content) <> '' AND length(content) <= 2000),
  embedding       vector(1024) NOT NULL,
  -- Which model made the embedding, such as '@cf/baai/bge-m3'. Embeddings
  -- from different models can't be compared, so a search reads only rows
  -- from the model in use, and says so when they don't match.
  embedding_model text         NOT NULL CHECK (embedding_model <> ''),
  PRIMARY KEY (org_id, document_id, line),
  -- Replacing a document deletes it and its passages go with it.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products get a plain description, so a search like "a chair for long
-- working days" can find them by meaning. The embedding stays NULL until
-- `npm run embed` fills it; the model name goes with it, or neither is set.
ALTER TABLE products
  ADD COLUMN description                 text CHECK (description IS NULL OR btrim(description) <> ''),
  ADD COLUMN description_embedding       vector(1024),
  ADD COLUMN description_embedding_model text,
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL));

-- One plain sentence per sample product, for every company that has them.
-- Seeded companies are copies of org_demo (src/db/seed.ts), so they have the
-- same 14 products, and later copies take the description with them.
--
-- products has FORCED row-level security and no company is set here, so an
-- owner without BYPASSRLS would update nothing. For this one statement the
-- table goes back to plain ENABLE, under which its owner (the role running
-- the migrations) sees every company's rows, and FORCE is put straight back.
-- It all happens in this file's single transaction, so no other session ever
-- sees products without FORCE.
ALTER TABLE products NO FORCE ROW LEVEL SECURITY;
UPDATE products AS p
   SET description = d.description
  FROM (VALUES
    ('LED Tube Light 4-pack',  'Four bright, energy-saving LED tube lights that replace old fluorescent tubes in offices, shops and warehouses.'),
    ('LED Desk Lamp',          'An adjustable LED lamp that gives focused light for reading and paperwork at a desk.'),
    ('Ceiling Panel Light',    'A flat LED panel set into the ceiling that lights a whole office or meeting room evenly.'),
    ('Gel Pen Box of 12',      'A box of twelve smooth-writing gel pens for everyday office writing.'),
    ('A4 Copy Paper Ream',     'Five hundred sheets of white A4 paper for printers, photocopiers and handwritten notes.'),
    ('Whiteboard 4x3 ft',      'A wall-mounted dry-erase board, four by three feet, for planning and presenting in meetings.'),
    ('Steel Filing Cabinet',   'A lockable steel cabinet with drawers for keeping paper files and records safe and organised.'),
    ('Archive Box 10-pack',    'Ten sturdy cardboard boxes for storing old files and records on shelves.'),
    ('Mobile Pedestal Drawer', 'A small set of drawers on wheels that fits under a desk to keep personal items and papers close.'),
    ('Oak Office Desk',        'A solid oak desk with a large work surface for a manager''s office or a home office.'),
    ('Ergonomic Mesh Chair',   'An adjustable office chair with a breathable mesh back and lumbar support for long working days.'),
    ('Visitor Chair',          'A simple padded chair for guests waiting in reception or sitting across a desk.'),
    ('Teak Conference Table',  'A large teak table that seats a team for meetings in a boardroom.'),
    ('Walnut Bookcase',        'A walnut bookcase with open shelves for books, binders and display items.')
  ) AS d (name, description)
 WHERE p.name = d.name;
ALTER TABLE products FORCE ROW LEVEL SECURITY;

-- Row-level security exactly as on every business table (0006): forced, one
-- policy for every role, USING for the rows a statement may see and WITH
-- CHECK for the rows it may write. No company set means no rows: it fails closed.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE  ROW LEVEL SECURITY;
ALTER TABLE policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages  FORCE  ROW LEVEL SECURITY;

CREATE POLICY company_rows ON policy_documents TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY company_rows ON policy_passages TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE skips row-level security, so nobody gets it (as in 0006).
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    REVOKE TRUNCATE ON policy_documents, policy_passages FROM neon_superuser;
  END IF;
END
$$;

-- The connector reads both tables for search, and add_policy_document
-- replaces a document: delete it (its passages go with it), insert the new
-- version. Passages are never edited in place, so no UPDATE on them.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents TO stockroom_connector;
GRANT SELECT, INSERT, DELETE         ON policy_passages  TO stockroom_connector;

-- 0006 stopped PUBLIC from running new functions by default, so a function
-- is callable only when a migration grants it on purpose. The <=> operator
-- and the other vector operators are pgvector functions, so the connector
-- needs EXECUTE on them. Grant it on the extension's own functions only, and
-- never on a SECURITY DEFINER one (test/rls-gaps.test.ts checks that).
-- Only functions this role owns: where the extension belongs to another role
-- (as can happen on Neon), the default revoke never touched them, so PUBLIC,
-- and with it the connector, can already run them.
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
      FROM pg_depend AS d
      JOIN pg_extension AS e ON e.oid = d.refobjid AND e.extname = 'vector'
      JOIN pg_proc AS p ON p.oid = d.objid
     WHERE d.classid = 'pg_proc'::regclass
       AND d.deptype = 'e'
       AND NOT p.prosecdef
       AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO stockroom_connector', fn);
  END LOOP;
END
$$;

-- No vector index yet. At a few dozen passages per company, Postgres reads
-- every row and the answer is exact. Step 8 shows this with EXPLAIN, then
-- adds an HNSW index in its own migration to see when it starts to matter.
