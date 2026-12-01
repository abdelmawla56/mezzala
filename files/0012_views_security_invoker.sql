-- migrate:up
-- A view runs with its OWNER's privileges. The owner here is the migration role (a superuser in dev), which
-- bypasses row-level security, so the app role could read other tenants' rows through any view
-- (reproduced: GCLUB saw a TEST-000 row through a plain view). security_invoker = true (PG 15+) makes the view
-- run as the caller, so the tables' policies apply.
-- Call SELECT mz_harden_views() at the end of any migration that creates a view.
CREATE OR REPLACE FUNCTION mz_harden_views() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.oid::regclass AS v
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind = 'v'
  LOOP
    EXECUTE format('ALTER VIEW %s SET (security_invoker = true)', r.v);
  END LOOP;
END $$;

REVOKE EXECUTE ON FUNCTION mz_harden_views() FROM PUBLIC;
SELECT mz_harden_views();

-- migrate:down
-- Data-preserving: the views keep security_invoker; only the helper goes.
DROP FUNCTION IF EXISTS mz_harden_views();
