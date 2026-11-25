-- migrate:up
-- 0011_register_rls_exempt.sql
-- Defines mz_register_rls_exempt(p_table text, p_reason text) helper function
-- to register global tables exempt from tenant RLS into mz_rls_exempt.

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

SELECT mz_harden_privileges();

-- migrate:down
DROP FUNCTION IF EXISTS mz_register_rls_exempt(text, text);
SELECT mz_harden_privileges();
