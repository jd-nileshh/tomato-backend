import pg from 'pg';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email text UNIQUE, password text, name text,
  lat double precision, lng double precision,
  capacity int CHECK (capacity > 0),
  load int NOT NULL DEFAULT 0,               -- pending offers + undelivered assigned orders
  CONSTRAINT rider_load CHECK (load >= 0 AND (capacity IS NULL OR load <= capacity))
);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users,
  restaurant_id uuid NOT NULL REFERENCES users,
  rider_id uuid REFERENCES users,
  status text NOT NULL DEFAULT 'PLACED' CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING',
  items jsonb NOT NULL,
  total numeric(12,2) NOT NULL,
  pickup_lat double precision NOT NULL, pickup_lng double precision NOT NULL,
  drop_lat double precision NOT NULL, drop_lng double precision NOT NULL,
  idem_key text NOT NULL, idem_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz, ready_at timestamptz, assigned_at timestamptz,
  picked_up_at timestamptz, delivered_at timestamptz, cancelled_at timestamptz,
  UNIQUE (customer_id, idem_key)
);
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders,
  rider_id uuid NOT NULL REFERENCES users,
  status text NOT NULL DEFAULT 'PENDING',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL
);
-- The database itself refuses a second live offer or a second winner for an order.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_rider ON offers (rider_id, status);
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id);
CREATE TABLE IF NOT EXISTS dispatch_jobs (
  order_id uuid PRIMARY KEY REFERENCES orders,
  run_at timestamptz NOT NULL DEFAULT now(),
  queued_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dispatch_due ON dispatch_jobs (run_at);
CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY, order_id uuid NOT NULL, received_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function createDb(url) {
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL ?? 20) });
  pool.on('error', (e) => console.error('pg pool', e.message));
  const tx = async (fn) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  };
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727001)');
    await c.query(SCHEMA);
  });
  return { pool, tx, q: async (sql, args) => (await pool.query(sql, args)).rows, close: () => pool.end() };
}
