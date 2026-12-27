-- A made-up online shop's help desk. Every person and company here is invented.
-- Some foreign keys are declared and some are not, as in most real databases.
CREATE TABLE teams (id int PRIMARY KEY, name text NOT NULL, region text NOT NULL);
CREATE TABLE users (id int PRIMARY KEY, full_name text NOT NULL, email text NOT NULL UNIQUE, role text NOT NULL, team_id int REFERENCES teams (id), password_hash text NOT NULL);
CREATE TABLE customers (id int PRIMARY KEY, name text NOT NULL, tier text NOT NULL, region text NOT NULL, created_at timestamptz NOT NULL);
CREATE TABLE products (id int PRIMARY KEY, sku text NOT NULL UNIQUE, name text NOT NULL, description text NOT NULL, price numeric(10,2) NOT NULL);
CREATE TABLE orders (id int PRIMARY KEY, order_number text NOT NULL UNIQUE, customer_id int NOT NULL REFERENCES customers (id), status text NOT NULL, total numeric(10,2) NOT NULL, placed_at timestamptz NOT NULL, delivered_at timestamptz);
CREATE TABLE order_items (order_id int REFERENCES orders (id), product_id int REFERENCES products (id), quantity int NOT NULL, PRIMARY KEY (order_id, product_id));
CREATE TYPE ticket_priority AS ENUM ('low', 'normal', 'high', 'urgent');
COMMENT ON TABLE customers IS 'A company or person that buys from the shop.';
CREATE TABLE tickets (
  id int PRIMARY KEY, code text NOT NULL UNIQUE, subject text NOT NULL, description text NOT NULL, status text NOT NULL, priority ticket_priority NOT NULL,
  customer_id int NOT NULL REFERENCES customers (id), order_id int,          -- not declared: found from its name and checked against the data
  assignee_id int REFERENCES users (id), blocked_by_id int REFERENCES tickets (id),
  opened_at timestamptz NOT NULL, due_on date, resolved_at timestamptz);
CREATE TABLE ticket_comments (id int PRIMARY KEY, ticket_id int NOT NULL REFERENCES tickets (id), body text NOT NULL, created_at timestamptz NOT NULL);
CREATE TABLE audit_log (happened_at timestamptz, line text);                  -- no primary key: left out of the draft

INSERT INTO teams VALUES (1, 'Support North', 'north'), (2, 'Support South', 'south');
INSERT INTO users VALUES
  (1, 'Maya Lindqvist', 'maya@shop.example', 'head of support', NULL, 'x'), (2, 'Tom Okafor', 'tom@shop.example', 'agent', 1, 'x'),
  (3, 'Lena Fischer', 'lena@shop.example', 'agent', 1, 'x'), (4, 'Ivo Marin', 'ivo@shop.example', 'agent', 2, 'x'), (5, 'Sara Haddad', 'sara@shop.example', 'agent', 2, 'x');
INSERT INTO customers VALUES
  (1, 'Birch & Co', 'gold', 'north', '2026-01-10'), (2, 'Harbor Cafe', 'silver', 'north', '2026-02-02'), (3, 'Juniper Studio', 'gold', 'south', '2026-02-20'),
  (4, 'Old Mill Bakery', 'bronze', 'south', '2026-04-05'), (5, 'Pine Street School', 'silver', 'north', '2026-05-18'), (6, 'Redwood Labs', 'gold', 'south', '2026-07-01');
INSERT INTO products VALUES
  (1, 'KT-100', 'Glass Kettle', 'Electric glass kettle, 1.7 litre.', 49.00), (2, 'GR-200', 'Burr Grinder', 'Conical burr coffee grinder.', 129.00),
  (3, 'MC-300', 'Drip Coffee Maker', 'Twelve cup drip machine with timer.', 89.00), (4, 'SC-400', 'Bean Scale', 'Scale accurate to 0.1 gram.', 25.00);
INSERT INTO orders VALUES
  (1, 'SO-1001', 1, 'delivered', 387.00, '2026-10-02', '2026-10-06'), (2, 'SO-1002', 2, 'delivered', 89.00, '2026-10-11', '2026-10-15'), (3, 'SO-1003', 3, 'shipped', 258.00, '2026-11-20', NULL),
  (4, 'SO-1004', 4, 'cancelled', 49.00, '2026-11-22', NULL), (5, 'SO-1005', 5, 'delivered', 178.00, '2026-11-25', '2026-11-30'), (6, 'SO-1006', 6, 'processing', 645.00, '2026-12-05', NULL),
  (7, 'SO-1007', 1, 'processing', 98.00, '2026-12-08', NULL), (8, 'SO-1008', 3, 'delivered', 25.00, '2026-12-09', '2026-12-12');
INSERT INTO order_items VALUES (1, 2, 3), (2, 3, 1), (3, 2, 2), (4, 1, 1), (5, 3, 2), (6, 2, 5), (7, 1, 2), (8, 4, 1);
INSERT INTO tickets VALUES
  (1, 'T-1', 'Grinder arrived with a cracked hopper', 'Three grinders were delivered and one hopper is cracked. The customer wants a replacement before their opening.', 'open', 'urgent', 1, 1, 2, NULL, '2026-12-01 09:00+00', '2026-12-05', NULL),
  (2, 'T-2', 'Refund for the damaged grinder', 'Refund cannot be issued until the damage claim is settled.', 'open', 'high', 1, 1, 3, 1, '2026-12-02 10:00+00', '2026-12-20', NULL),
  (3, 'T-3', 'Coffee maker timer resets overnight', 'The timer loses its setting after a power cut.', 'waiting', 'normal', 2, 2, 2, NULL, '2026-12-03 11:00+00', '2026-12-18', NULL),
  (4, 'T-4', 'Parcel is stuck in transit', 'Tracking has not moved for nine days.', 'open', 'high', 3, 3, 4, NULL, '2026-12-04 08:30+00', '2026-12-09', NULL),
  (5, 'T-5', 'Invoice shows the wrong address', 'The school needs a corrected invoice for its audit.', 'resolved', 'low', 5, 5, 3, NULL, '2026-12-01 15:00+00', '2026-12-10', '2026-12-04 12:00+00'),
  (6, 'T-6', 'Asks for a bulk discount', 'Five grinders now, ten more in spring.', 'open', 'normal', 6, 6, 5, NULL, '2026-12-06 13:00+00', '2026-12-22', NULL),
  (7, 'T-7', 'Goodwill credit after the refund', 'Send a credit note once the refund is done.', 'open', 'low', 1, 1, 2, 2, '2026-12-07 09:30+00', NULL, NULL),
  (8, 'T-8', 'Cancelled order was still charged', 'The card was charged for a cancelled kettle order.', 'open', 'urgent', 4, 4, 4, NULL, '2026-12-08 16:00+00', '2026-12-11', NULL),
  (9, 'T-9', 'Scale reads two grams high', 'Calibration did not help.', 'resolved', 'normal', 3, 8, 5, NULL, '2026-12-10 10:00+00', '2026-12-17', '2026-12-14 09:00+00');
INSERT INTO ticket_comments VALUES
  (1, 1, 'Photos received. The courier has accepted the claim.', '2026-12-02 09:00+00'), (2, 1, 'Replacement hopper is out of stock until the 15th.', '2026-12-03 14:00+00'),
  (3, 4, 'Courier says the depot is flooded and parcels are delayed.', '2026-12-08 09:00+00'), (4, 8, 'Finance is reversing the charge.', '2026-12-09 10:00+00'), (5, 6, 'Sales suggested ten percent for fifteen units.', '2026-12-07 11:00+00');
