-- migrate:up
-- TG-ENG-01: Composite hot-path indexes for annotation_revision, tg_lineup, sync_set, sync_anchor, and audit_log.
CREATE INDEX IF NOT EXISTS idx_annotation_revision_club_ann_rev
  ON annotation_revision (club_id, annotation_id, rev DESC);

CREATE INDEX IF NOT EXISTS idx_tg_lineup_club_match_side_ver
  ON tg_lineup (club_id, match_id, side, version DESC);

CREATE INDEX IF NOT EXISTS idx_sync_set_club_match_ver
  ON sync_set (club_id, match_id, version DESC);

CREATE INDEX IF NOT EXISTS idx_sync_anchor_club_set_video
  ON sync_anchor (club_id, sync_set_id, video_ms);

CREATE INDEX IF NOT EXISTS idx_audit_log_club_entity_id
  ON audit_log (club_id, entity, entity_id, id DESC);

-- migrate:down
DROP INDEX IF EXISTS idx_audit_log_club_entity_id;
DROP INDEX IF EXISTS idx_sync_anchor_club_set_video;
DROP INDEX IF EXISTS idx_sync_set_club_match_ver;
DROP INDEX IF EXISTS idx_tg_lineup_club_match_side_ver;
DROP INDEX IF EXISTS idx_annotation_revision_club_ann_rev;
