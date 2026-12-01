-- migrate:up
-- Move squad_member, tg_invite, and audit_log out of mz_rls_exempt into mz_tenant_tables.
-- They now carry club_id and are isolated per tenant.
DELETE FROM mz_rls_exempt WHERE table_name IN ('squad_member', 'tg_invite', 'audit_log');

INSERT INTO mz_tenant_tables (table_name, parent_table) VALUES
  ('squad_member', NULL),
  ('tg_invite', NULL)
ON CONFLICT (table_name) DO NOTHING;

-- Custom RLS policies on audit_log per Phase 0b:
-- INSERT allowed when club_id IS NULL or equals mz_club(); SELECT only when club_id = mz_club().
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'audit_log') THEN
    ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
    ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS mz_tenant ON audit_log;
    DROP POLICY IF EXISTS mz_tenant_insert ON audit_log;
    DROP POLICY IF EXISTS mz_tenant_select ON audit_log;
    DROP POLICY IF EXISTS mz_owner ON audit_log;

    CREATE POLICY mz_tenant_insert ON audit_log FOR INSERT TO mz_app
      WITH CHECK (club_id IS NULL OR club_id = mz_club());

    CREATE POLICY mz_tenant_select ON audit_log FOR SELECT TO mz_app
      USING (club_id = mz_club());

    CREATE POLICY mz_owner ON audit_log FOR ALL TO mezzala
      USING (true) WITH CHECK (true);
  END IF;
END $$;

SELECT mz_apply_tenant_rls();
SELECT mz_enforce_club_id();
SELECT mz_harden_privileges();

-- migrate:down
DO $$
DECLARE
  v_cnt bigint;
BEGIN
  SELECT (SELECT count(*) FROM audit_log)
       + (SELECT count(*) FROM squad_member)
       + (SELECT count(*) FROM tg_invite)
    INTO v_cnt;
  IF v_cnt > 0 THEN
    RAISE EXCEPTION 'Refusing 0009 down-migration: % tenant-scoped rows exist in audit_log/squad_member/tg_invite', v_cnt;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'audit_log') THEN
    DROP POLICY IF EXISTS mz_tenant_insert ON audit_log;
    DROP POLICY IF EXISTS mz_tenant_select ON audit_log;
    DROP POLICY IF EXISTS mz_owner ON audit_log;
    ALTER TABLE audit_log NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE audit_log DISABLE ROW LEVEL SECURITY;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'squad_member') THEN
    DROP POLICY IF EXISTS mz_tenant ON squad_member;
    DROP POLICY IF EXISTS mz_owner ON squad_member;
    DROP TRIGGER IF EXISTS mz_fill_club ON squad_member;
    ALTER TABLE squad_member NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE squad_member DISABLE ROW LEVEL SECURITY;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'tg_invite') THEN
    DROP POLICY IF EXISTS mz_tenant ON tg_invite;
    DROP POLICY IF EXISTS mz_owner ON tg_invite;
    DROP TRIGGER IF EXISTS mz_fill_club ON tg_invite;
    ALTER TABLE tg_invite NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE tg_invite DISABLE ROW LEVEL SECURITY;
  END IF;
END $$;
DELETE FROM mz_tenant_tables WHERE table_name IN ('squad_member', 'tg_invite');
INSERT INTO mz_rls_exempt (table_name, reason) VALUES
  ('squad_member', 'DEBT T2: legacy, no club_id'),
  ('tg_invite', 'DEBT T2: tagger lists are global by user role'),
  ('audit_log', 'DEBT: legacy, no club_id')
ON CONFLICT DO NOTHING;
SELECT mz_apply_tenant_rls();
SELECT mz_harden_privileges();
