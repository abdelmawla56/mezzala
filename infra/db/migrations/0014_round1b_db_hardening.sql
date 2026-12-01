-- migrate:up
-- Round 1b Cluster D: Composite cross-match/cross-tenant FKs (NOT VALID -> VALIDATE)
-- and mz_register_rls_exempt privilege/search_path hardening.

-- 1. Composite (club_id, match_id, id) unique keys on media_asset and tagging_pass
ALTER TABLE media_asset ADD CONSTRAINT media_asset_club_match_id_key UNIQUE (club_id, match_id, id);
ALTER TABLE tagging_pass ADD CONSTRAINT tagging_pass_club_match_id_key UNIQUE (club_id, match_id, id);

-- 2. Composite FKs preventing cross-club or cross-match references (NOT VALID then VALIDATE)
ALTER TABLE tagging_pass
  ADD CONSTRAINT tagging_pass_club_match_asset_fk
  FOREIGN KEY (club_id, match_id, media_asset_id) REFERENCES media_asset (club_id, match_id, id)
  NOT VALID;
ALTER TABLE tagging_pass VALIDATE CONSTRAINT tagging_pass_club_match_asset_fk;

ALTER TABLE counting_assignment DROP CONSTRAINT IF EXISTS counting_assignment_club_pass_fk;
ALTER TABLE counting_assignment
  ADD CONSTRAINT counting_assignment_club_match_pass_fk
  FOREIGN KEY (club_id, match_id, pass_id) REFERENCES tagging_pass (club_id, match_id, id)
  NOT VALID;
ALTER TABLE counting_assignment VALIDATE CONSTRAINT counting_assignment_club_match_pass_fk;

-- 3. Harden mz_register_rls_exempt: fixed search_path and revoke EXECUTE from PUBLIC and mz_app
ALTER FUNCTION mz_register_rls_exempt(text, text) SET search_path = public, pg_temp;
REVOKE EXECUTE ON FUNCTION mz_register_rls_exempt(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION mz_register_rls_exempt(text, text) FROM mz_app;

-- migrate:down
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM counting_assignment) OR EXISTS (SELECT 1 FROM tagging_pass WHERE media_asset_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Refusing 0014 down-migration: would remove cross-match FK protection on existing rows';
  END IF;
END $$;

ALTER FUNCTION mz_register_rls_exempt(text, text) RESET search_path;
GRANT EXECUTE ON FUNCTION mz_register_rls_exempt(text, text) TO PUBLIC;

ALTER TABLE counting_assignment DROP CONSTRAINT IF EXISTS counting_assignment_club_match_pass_fk;
ALTER TABLE counting_assignment
  ADD CONSTRAINT counting_assignment_club_pass_fk
  FOREIGN KEY (club_id, pass_id) REFERENCES tagging_pass (club_id, id);

ALTER TABLE tagging_pass DROP CONSTRAINT IF EXISTS tagging_pass_club_match_asset_fk;
ALTER TABLE tagging_pass DROP CONSTRAINT IF EXISTS tagging_pass_club_match_id_key;
ALTER TABLE media_asset DROP CONSTRAINT IF EXISTS media_asset_club_match_id_key;
