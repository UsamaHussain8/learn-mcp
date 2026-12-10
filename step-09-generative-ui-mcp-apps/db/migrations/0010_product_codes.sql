-- Product codes (SKUs), the kind of text search by meaning blurs (book lesson
-- 19.14): "FN-720" has no meaning for an embeddings model to learn, so a
-- search for it can rank the wrong chair first. The question set
-- (evals/retrieval.json) asks for products by code to measure whether search
-- by words beside search by meaning helps.
--
-- A new file, not an edit to 0009: a migration that may have run never changes.

ALTER TABLE products
  ADD COLUMN sku text CHECK (sku IS NULL OR sku ~ '^[A-Z]{2}-[0-9]{3}$');

-- One code per product within a company. Two companies may use the same code,
-- because org_id is part of the key, as everywhere else.
ALTER TABLE products ADD CONSTRAINT products_org_sku_unique UNIQUE (org_id, sku);

-- A code for every sample product, for every company that has them (seeded
-- companies are copies of org_demo, and later copies take the code along).
-- Prefixes by category: LT lighting, ST stationery, SG storage, FN furniture.
--
-- As in 0009, the update runs with plain ENABLE for this one statement, so
-- the owner running the migration sees every company's rows; FORCE is put
-- straight back, inside this file's single transaction.
ALTER TABLE products NO FORCE ROW LEVEL SECURITY;
UPDATE products AS p
   SET sku = c.sku
  FROM (VALUES
    ('LED Tube Light 4-pack',  'LT-104'),
    ('LED Desk Lamp',          'LT-210'),
    ('Ceiling Panel Light',    'LT-330'),
    ('Gel Pen Box of 12',      'ST-112'),
    ('A4 Copy Paper Ream',     'ST-405'),
    ('Whiteboard 4x3 ft',      'ST-430'),
    ('Steel Filing Cabinet',   'SG-610'),
    ('Archive Box 10-pack',    'SG-620'),
    ('Mobile Pedestal Drawer', 'SG-640'),
    ('Oak Office Desk',        'FN-701'),
    ('Ergonomic Mesh Chair',   'FN-710'),
    ('Visitor Chair',          'FN-720'),
    ('Teak Conference Table',  'FN-740'),
    ('Walnut Bookcase',        'FN-760')
  ) AS c (name, sku)
 WHERE p.name = c.name;

-- The text a product is searched by now includes its code (src/retrieval/
-- store.ts), so an embedding made before this migration is out of date.
-- Clear it: find_products then says the catalog isn't searchable yet, rather
-- than search stale vectors, until npm run embed makes new ones.
UPDATE products SET description_embedding = NULL, description_embedding_model = NULL
 WHERE description_embedding IS NOT NULL;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
