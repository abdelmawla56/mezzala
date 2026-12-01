-- migrate:up
-- Round 1b Cluster A: DB-backed IP rate limiter store (shared across instances, TTL-expiring)
CREATE TABLE IF NOT EXISTS ip_rate_limit (
  ip       text PRIMARY KEY,
  attempts int  NOT NULL DEFAULT 0,
  reset_at timestamptz NOT NULL
);

SELECT mz_register_rls_exempt('ip_rate_limit', 'pre-auth IP rate limiting; users have no club');
SELECT mz_apply_tenant_rls();
SELECT mz_harden_privileges();

-- migrate:down
DROP TABLE IF EXISTS ip_rate_limit;
DELETE FROM mz_rls_exempt WHERE table_name = 'ip_rate_limit';
SELECT mz_harden_privileges();
