-- migrate:up
-- Move squad_member and tg_invite out of mz_rls_exempt into mz_tenant_tables.
-- They now carry club_id and are isolated per tenant.
DELETE FROM mz_rls_exempt WHERE table_name IN ('squad_member', 'tg_invite');

INSERT INTO mz_tenant_tables (table_name, parent_table) VALUES
  ('squad_member', NULL),
  ('tg_invite', NULL)
ON CONFLICT (table_name) DO NOTHING;

SELECT mz_apply_tenant_rls();
SELECT mz_enforce_club_id();
SELECT mz_harden_privileges();

-- migrate:down
DELETE FROM mz_tenant_tables WHERE table_name IN ('squad_member', 'tg_invite');
INSERT INTO mz_rls_exempt (table_name, reason) VALUES
  ('squad_member', 'DEBT T2: legacy, no club_id'),
  ('tg_invite', 'DEBT T2: tagger lists are global by user role')
ON CONFLICT DO NOTHING;
SELECT mz_apply_tenant_rls();
SELECT mz_harden_privileges();
