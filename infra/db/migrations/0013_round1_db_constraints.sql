-- migrate:up
-- Round 1: DB integrity, cross-tenant constraints, and email normalization index

-- 1. Case-insensitive unique index on users(email)
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email));

-- 2. Scope annotation.client_op_id uniqueness per tenant (club_id, client_op_id)
ALTER TABLE annotation DROP CONSTRAINT IF EXISTS annotation_client_op_id_key;
ALTER TABLE annotation ADD CONSTRAINT annotation_club_client_op_id_key UNIQUE (club_id, client_op_id);

-- 3. Scope tagger_profile by tenant (club_id) and enable RLS
ALTER TABLE tagger_profile ADD COLUMN IF NOT EXISTS club_id text NOT NULL DEFAULT 'GCLUB' REFERENCES tenant(id);
ALTER TABLE tagger_profile DROP CONSTRAINT IF EXISTS tagger_profile_user_id_key;
ALTER TABLE tagger_profile ADD CONSTRAINT tagger_profile_club_user_key UNIQUE (club_id, user_id);

DELETE FROM mz_rls_exempt WHERE table_name = 'tagger_profile';
INSERT INTO mz_tenant_tables (table_name, parent_table) VALUES ('tagger_profile', NULL)
ON CONFLICT (table_name) DO NOTHING;

-- 4. Composite (club_id, id) unique keys on parent tables
ALTER TABLE rights_record ADD CONSTRAINT rights_record_club_id_id_key UNIQUE (club_id, id);
ALTER TABLE tg_match ADD CONSTRAINT tg_match_club_id_id_key UNIQUE (club_id, id);
ALTER TABLE tagging_pass ADD CONSTRAINT tagging_pass_club_id_id_key UNIQUE (club_id, id);
ALTER TABLE annotation ADD CONSTRAINT annotation_club_id_id_key UNIQUE (club_id, id);

-- 5. Composite (club_id, ...) foreign keys on child tables (FK checks bypass RLS)
ALTER TABLE media_asset
  ADD CONSTRAINT media_asset_club_rights_fk
  FOREIGN KEY (club_id, rights_record_id) REFERENCES rights_record (club_id, id);

ALTER TABLE media_asset
  ADD CONSTRAINT media_asset_club_match_fk
  FOREIGN KEY (club_id, match_id) REFERENCES tg_match (club_id, id);

ALTER TABLE tagging_pass
  ADD CONSTRAINT tagging_pass_club_match_fk
  FOREIGN KEY (club_id, match_id) REFERENCES tg_match (club_id, id);

ALTER TABLE tg_coverage
  ADD CONSTRAINT tg_coverage_club_pass_fk
  FOREIGN KEY (club_id, pass_id) REFERENCES tagging_pass (club_id, id);

ALTER TABLE annotation
  ADD CONSTRAINT annotation_club_match_fk
  FOREIGN KEY (club_id, match_id) REFERENCES tg_match (club_id, id);

ALTER TABLE annotation
  ADD CONSTRAINT annotation_club_pass_fk
  FOREIGN KEY (club_id, pass_id) REFERENCES tagging_pass (club_id, id);

ALTER TABLE counting_assignment
  ADD CONSTRAINT counting_assignment_club_match_fk
  FOREIGN KEY (club_id, match_id) REFERENCES tg_match (club_id, id);

ALTER TABLE counting_assignment
  ADD CONSTRAINT counting_assignment_club_pass_fk
  FOREIGN KEY (club_id, pass_id) REFERENCES tagging_pass (club_id, id);

ALTER TABLE adjudication
  ADD CONSTRAINT adjudication_club_match_fk
  FOREIGN KEY (club_id, match_id) REFERENCES tg_match (club_id, id);

ALTER TABLE tg_match_status
  ADD CONSTRAINT tg_match_status_club_match_fk
  FOREIGN KEY (club_id, match_id) REFERENCES tg_match (club_id, id);

ALTER TABLE match_signoff
  ADD CONSTRAINT match_signoff_club_match_fk
  FOREIGN KEY (club_id, match_id) REFERENCES tg_match (club_id, id);

ALTER TABLE event_snapshot
  ADD CONSTRAINT event_snapshot_club_match_fk
  FOREIGN KEY (club_id, match_id) REFERENCES tg_match (club_id, id);

SELECT mz_apply_tenant_rls();
SELECT mz_enforce_club_id();
SELECT mz_harden_privileges();
SELECT mz_harden_views();

-- migrate:down
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM tagger_profile) THEN
    RAISE EXCEPTION 'Refusing 0013 down-migration: tagger_profile has rows whose club_id would be discarded';
  END IF;
  IF EXISTS (
    SELECT client_op_id FROM annotation GROUP BY client_op_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Refusing 0013 down-migration: annotation has cross-tenant client_op_id duplicates';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'tagger_profile') THEN
    DROP POLICY IF EXISTS mz_tenant ON tagger_profile;
    DROP POLICY IF EXISTS mz_owner ON tagger_profile;
    DROP TRIGGER IF EXISTS mz_fill_club ON tagger_profile;
    ALTER TABLE tagger_profile NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE tagger_profile DISABLE ROW LEVEL SECURITY;
  END IF;
END $$;
ALTER TABLE event_snapshot DROP CONSTRAINT IF EXISTS event_snapshot_club_match_fk;
ALTER TABLE match_signoff DROP CONSTRAINT IF EXISTS match_signoff_club_match_fk;
ALTER TABLE tg_match_status DROP CONSTRAINT IF EXISTS tg_match_status_club_match_fk;
ALTER TABLE adjudication DROP CONSTRAINT IF EXISTS adjudication_club_match_fk;
ALTER TABLE counting_assignment DROP CONSTRAINT IF EXISTS counting_assignment_club_pass_fk;
ALTER TABLE counting_assignment DROP CONSTRAINT IF EXISTS counting_assignment_club_match_fk;
ALTER TABLE annotation DROP CONSTRAINT IF EXISTS annotation_club_pass_fk;
ALTER TABLE annotation DROP CONSTRAINT IF EXISTS annotation_club_match_fk;
ALTER TABLE tg_coverage DROP CONSTRAINT IF EXISTS tg_coverage_club_pass_fk;
ALTER TABLE tagging_pass DROP CONSTRAINT IF EXISTS tagging_pass_club_match_fk;
ALTER TABLE media_asset DROP CONSTRAINT IF EXISTS media_asset_club_match_fk;
ALTER TABLE media_asset DROP CONSTRAINT IF EXISTS media_asset_club_rights_fk;

ALTER TABLE annotation DROP CONSTRAINT IF EXISTS annotation_club_id_id_key;
ALTER TABLE tagging_pass DROP CONSTRAINT IF EXISTS tagging_pass_club_id_id_key;
ALTER TABLE tg_match DROP CONSTRAINT IF EXISTS tg_match_club_id_id_key;
ALTER TABLE rights_record DROP CONSTRAINT IF EXISTS rights_record_club_id_id_key;

DELETE FROM mz_tenant_tables WHERE table_name = 'tagger_profile';
INSERT INTO mz_rls_exempt (table_name, reason) VALUES ('tagger_profile', 'DEBT T2: tagger lists are global by user role') ON CONFLICT DO NOTHING;
ALTER TABLE tagger_profile DROP CONSTRAINT IF EXISTS tagger_profile_club_user_key;
ALTER TABLE tagger_profile DROP COLUMN IF EXISTS club_id;
ALTER TABLE tagger_profile ADD CONSTRAINT tagger_profile_user_id_key UNIQUE (user_id);

ALTER TABLE annotation DROP CONSTRAINT IF EXISTS annotation_club_client_op_id_key;
ALTER TABLE annotation ADD CONSTRAINT annotation_client_op_id_key UNIQUE (client_op_id);
DROP INDEX IF EXISTS idx_users_email_lower;

SELECT mz_apply_tenant_rls();
SELECT mz_harden_privileges();
