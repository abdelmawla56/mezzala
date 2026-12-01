-- migrate:up
-- 0010_login_lockout.sql
-- Defines mz_register_rls_exempt and creates DB-persisted login_lockout tracking (Pack Risk T8).
-- Users have NO club_id (auth happens before tenant is selected), so this table is global and exempt from tenant RLS.

CREATE OR REPLACE FUNCTION mz_register_rls_exempt(p_table text, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  INSERT INTO mz_rls_exempt (table_name, reason)
  VALUES (p_table, p_reason)
  ON CONFLICT (table_name) DO UPDATE SET reason = EXCLUDED.reason;
END;
$$;

CREATE TABLE IF NOT EXISTS login_lockout (
  email          text PRIMARY KEY,
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  last_failed_at timestamptz NOT NULL DEFAULT now()
);

SELECT mz_register_rls_exempt('login_lockout', 'auth rate limiting by email; users have no club');

SELECT mz_apply_tenant_rls();
SELECT mz_enforce_club_id();
SELECT mz_harden_privileges();

-- migrate:down
DROP TABLE IF EXISTS login_lockout;
DELETE FROM mz_rls_exempt WHERE table_name = 'login_lockout';
DROP FUNCTION IF EXISTS mz_register_rls_exempt(text, text);
SELECT mz_harden_privileges();
