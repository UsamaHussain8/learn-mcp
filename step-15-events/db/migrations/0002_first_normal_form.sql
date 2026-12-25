-- 0002: FIRST NORMAL FORM (1NF)
--
-- The rule: every cell holds one value, and every row can be told apart by a key.
--
-- What breaks it in staging.flat_sales: four rows hold lists in
-- product_name, unit_price and quantity ("Oak Office Desk, Ergonomic Mesh Chair",
-- "42000.00, 18500.00", "2, 2"). One row is really two order lines, so you
-- can't total revenue or count desks without splitting text. Because of those
-- rows, unit_price and quantity also had to be text, not numbers.
--
-- The fix: one row per product per order, with real numeric types. The key
-- is (org_id, order_id, product_name): an order lists each product once.
--
-- org_id: the sheet is the sales history of one company. We load it into a
-- demo company, 'org_demo', and from here on every row carries its company
-- (seed it into your own company with `npm run db:seed`).

CREATE TABLE staging.sales_1nf (
  org_id           text          NOT NULL,
  order_id         integer       NOT NULL,
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity         integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name)
);

-- Split each list cell on ",", ";" or "/" and line the pieces up by position:
-- unnest() with several arrays walks them side by side, so the first name goes
-- with the first price and the first quantity. A category cell that holds one
-- value (all four messy rows sell products of one category) is used for every
-- piece, which is what coalesce does.
INSERT INTO staging.sales_1nf
SELECT 'org_demo', f.order_id, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       btrim(p.name), coalesce(btrim(p.category), f.product_category),
       btrim(p.price)::numeric(12,2), btrim(p.qty)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  regexp_split_to_array(f.product_name,     '\s*[,;/]\s*'),
  regexp_split_to_array(f.product_category, '\s*[,;/]\s*'),
  regexp_split_to_array(f.unit_price,       '\s*[,;/]\s*'),
  regexp_split_to_array(f.quantity,         '\s*[,;/]\s*')
) AS p(name, category, price, qty);
