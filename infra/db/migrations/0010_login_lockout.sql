-- migrate:up
-- 0010_login_lockout.sql
-- DB-persisted failed login attempts & lockout tracking (Pack Risk T8).
-- Users have NO club_id (auth happens before tenant is selected), so this table is global and exempt from tenant RLS.

CREATE TABLE IF NOT EXISTS login_lockout (
  email          text PRIMARY KEY,
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  last_failed_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO mz_rls_exempt (table_name, reason) VALUES
  ('login_lockout', 'auth rate limiting by email; users have no club')
ON CONFLICT (table_name) DO UPDATE SET reason = EXCLUDED.reason;

SELECT mz_apply_tenant_rls();
SELECT mz_enforce_club_id();
SELECT mz_harden_privileges();

-- migrate:down
DROP TABLE IF EXISTS login_lockout;
DELETE FROM mz_rls_exempt WHERE table_name = 'login_lockout';
SELECT mz_harden_privileges();
