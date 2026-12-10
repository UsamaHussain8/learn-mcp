-- The three anomalies of a flat table, shown on staging.flat_sales.
-- Run on the dev branch (Neon SQL editor, or psql). Every change below sits
-- inside BEGIN ... ROLLBACK, so the table is exactly the same afterwards.
-- This file is not a migration: `npm run db:migrate` never runs it.

-- 1. UPDATE ANOMALY: one fact stored on many rows goes out of step.
-- Data Darbar Stores moved from Lahore to Islamabad. The city is repeated on
-- every row, and only some rows were updated, so the sheet now holds two
-- answers to "where is this customer?".
SELECT customer_city, count(*) AS rows, min(order_date) AS first_order, max(order_date) AS last_order
FROM staging.flat_sales
WHERE customer_email = 'info@datadarbar.example'
GROUP BY customer_city
ORDER BY first_order;

-- Fixing it means changing every copy. Forget the WHERE on one of them, or
-- run it while someone adds a new row, and it breaks again:
BEGIN;
UPDATE staging.flat_sales SET customer_city = 'Islamabad'
WHERE customer_email = 'info@datadarbar.example';   -- 15 copies of one fact
SELECT DISTINCT customer_city FROM staging.flat_sales WHERE customer_email = 'info@datadarbar.example';
ROLLBACK;

-- 2. INSERT ANOMALY: a fact can't be stored until something else happens.
-- Stockroom adds a new product to its catalog, a Standing Desk at 64,000.
-- There is nowhere to put it without inventing an order, because every row
-- must have an order_id, order_date and customer. This fails with
-- "null value in column order_id ... violates not-null constraint":
BEGIN;
INSERT INTO staging.flat_sales (line_no, product_name, product_category, unit_price)
VALUES (9999, 'Standing Desk', 'Furniture', '64000.00');
ROLLBACK;

-- 3. DELETE ANOMALY: deleting one fact destroys another.
-- The Teak Conference Table was sold once. Cancel that order and the table
-- disappears from the catalog: its name, category and price were only ever
-- stored on that order's row.
SELECT order_id, customer_name, product_name, product_category, unit_price
FROM staging.flat_sales WHERE product_name = 'Teak Conference Table';

BEGIN;
DELETE FROM staging.flat_sales
WHERE order_id = (SELECT order_id FROM staging.flat_sales WHERE product_name = 'Teak Conference Table');
SELECT count(*) AS teak_rows_left, 'and no other row knows its price or category' AS note
FROM staging.flat_sales WHERE product_name = 'Teak Conference Table';
ROLLBACK;

-- Bonus, the 1NF problem: cells holding several values. You can't total
-- these rows, or even count how many desks were sold, without splitting text.
SELECT line_no, product_name, unit_price, quantity
FROM staging.flat_sales
WHERE product_name ~ '[,;/]'
ORDER BY line_no;
