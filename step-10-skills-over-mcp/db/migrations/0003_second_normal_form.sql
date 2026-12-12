-- 0003: SECOND NORMAL FORM (2NF)
--
-- The rule: 1NF, and every non-key column depends on the WHOLE key, not on
-- part of it.
--
-- What breaks it in staging.sales_1nf, whose key is (org_id, order_id, product_name):
-- - order_date, customer_name, customer_email and customer_city depend on
--   order_id alone. An order with three lines repeats them three times.
-- - product_category depends on product_name alone. Every sale of a lamp
--   repeats "Lighting".
-- - unit_price and quantity depend on the whole key (this product, on this
--   order), so they stay with the order line.
--
-- The fix: split by what each fact depends on. One table per key.

CREATE TABLE staging.orders_2nf (
  org_id         text    NOT NULL,
  order_id       integer NOT NULL,
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE staging.products_2nf (
  org_id           text NOT NULL,
  product_name     text NOT NULL,
  product_category text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_id     integer       NOT NULL,
  product_name text          NOT NULL,
  unit_price   numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name),
  FOREIGN KEY (org_id, order_id)     REFERENCES staging.orders_2nf (org_id, order_id),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- DISTINCT works because, within one order, these columns are the same on
-- every line. If they weren't, the primary key would refuse the second copy
-- and this migration would fail, which is what we'd want to know.
INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

INSERT INTO staging.products_2nf
SELECT DISTINCT org_id, product_name, product_category
FROM staging.sales_1nf;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_id, product_name, unit_price, quantity
FROM staging.sales_1nf;
