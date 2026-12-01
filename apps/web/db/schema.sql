-- ============================================================
-- apps/web/db/schema.sql
-- REFERENCE-ONLY SNAPSHOT (canonical schema is managed via infra/db/migrations/*.sql).
-- MEZZALA Tagging Data Model (from Developer Pack §3, db/schema.sql:173-344)
-- 44 tables + v_annotation_current view + legacy tables.
-- ============================================================

-- ── Trigger Function: mz_append_only ────────────────────────
CREATE OR REPLACE FUNCTION mz_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: corrections must be new revisions', TG_TABLE_NAME;
END $$;

-- ── Core Tenants ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tenant (
  id         text PRIMARY KEY,
  name       text NOT NULL,
  name_ar    text NOT NULL,
  is_test    boolean NOT NULL DEFAULT false
);

-- ── Users & Sessions (users has NO club_id per Rule 3 / §5.1)
CREATE TABLE IF NOT EXISTS users (
  id            serial PRIMARY KEY,
  email         text   NOT NULL UNIQUE,
  name          text   NOT NULL,
  name_ar       text   NOT NULL,
  role          text   NOT NULL CHECK (role IN ('admin','coach','td','analyst','board','player','annotator','qa_lead')),
  shirt         int    CHECK (shirt >= 0 AND shirt <= 99),
  password_hash text   NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id    int  NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS verify_state (
  id         serial PRIMARY KEY,
  email      text NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used       boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS login_lockout (
  email           text PRIMARY KEY,
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until    timestamptz,
  last_failed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id         bigserial PRIMARY KEY,
  user_id    int REFERENCES users(id),
  club_id    text REFERENCES tenant(id),
  action     text NOT NULL,
  entity     text,
  entity_id  text,
  payload    jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ── Tenant Flags ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tenant_flag (
  id         bigserial PRIMARY KEY,
  club_id    text NOT NULL REFERENCES tenant(id),
  flag       text NOT NULL,
  value      text NOT NULL,
  reason     text,
  dec_ref    text,
  created_by int  REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ── Teams & Matches ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tg_team (
  id             serial PRIMARY KEY,
  club_id        text NOT NULL REFERENCES tenant(id),
  name           text NOT NULL,
  name_ar        text NOT NULL,
  code           text NOT NULL,
  is_tenant_team boolean NOT NULL DEFAULT false,
  UNIQUE(club_id, code)
);

CREATE TABLE IF NOT EXISTS tg_match (
  id             serial PRIMARY KEY,
  club_id        text NOT NULL REFERENCES tenant(id),
  code           text NOT NULL,
  match_date     date,
  home_team_id   int REFERENCES tg_team(id),
  away_team_id   int REFERENCES tg_team(id),
  competition    text,
  venue          text,
  round          text,
  pitch_length_m numeric(5,2),
  pitch_width_m  numeric(5,2),
  legacy_mid     text,
  status         text NOT NULL DEFAULT 'draft',
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tg_match_status (
  id         bigserial PRIMARY KEY,
  club_id    text NOT NULL REFERENCES tenant(id),
  match_id   int  NOT NULL REFERENCES tg_match(id),
  status     text NOT NULL CHECK (status IN ('setup','tagging','in_review','signed','reopened')),
  reason     text,
  changed_by int  REFERENCES users(id),
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tg_lineup (
  id            serial PRIMARY KEY,
  club_id       text NOT NULL REFERENCES tenant(id),
  match_id      int  NOT NULL REFERENCES tg_match(id),
  side          text NOT NULL CHECK (side IN ('own','opp')),
  version       int  NOT NULL DEFAULT 1,
  shirt         int  CHECK (shirt >= 0 AND shirt <= 99),
  label         text NOT NULL,
  player_key    text NOT NULL,
  position_code text,
  starter       boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tg_minors (
  id          serial PRIMARY KEY,
  club_id     text NOT NULL REFERENCES tenant(id),
  match_id    int  NOT NULL REFERENCES tg_match(id),
  side        text NOT NULL CHECK (side IN ('own','opp')),
  status      text NOT NULL CHECK (status IN ('none','present','unknown')),
  declared_by int  REFERENCES users(id),
  declared_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tg_timeline (
  id         bigserial PRIMARY KEY,
  club_id    text NOT NULL REFERENCES tenant(id),
  match_id   int  NOT NULL REFERENCES tg_match(id),
  event_code text NOT NULL,
  period     int  NOT NULL,
  period_ms  bigint NOT NULL,
  data       jsonb NOT NULL DEFAULT '{}'::jsonb,
  withdrawn  boolean NOT NULL DEFAULT false,
  created_by int  REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tg_direction (
  id         serial PRIMARY KEY,
  club_id    text NOT NULL REFERENCES tenant(id),
  match_id   int  NOT NULL REFERENCES tg_match(id),
  period     int  NOT NULL,
  attack_dir text NOT NULL CHECK (attack_dir IN ('left_to_right','right_to_left')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ── Rights Records & Media Assets ───────────────────────────
CREATE TABLE IF NOT EXISTS rights_record (
  id                 serial PRIMARY KEY,
  club_id            text NOT NULL REFERENCES tenant(id),
  match_id           int  REFERENCES tg_match(id),
  source             text NOT NULL,
  purpose            text NOT NULL,
  uploader_id        int  REFERENCES users(id),
  counsel_opinion_id text,
  vendor_permissions jsonb DEFAULT '{}'::jsonb,
  academy_flag       boolean NOT NULL DEFAULT false,
  retention_class    text NOT NULL DEFAULT 'standard',
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','expired','withdrawn')),
  valid_from         timestamptz NOT NULL DEFAULT now(),
  valid_to           timestamptz,
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS media_asset (
  id                 serial PRIMARY KEY,
  club_id            text NOT NULL REFERENCES tenant(id),
  match_id           int  NOT NULL REFERENCES tg_match(id),
  kind               text NOT NULL CHECK (kind IN ('original','proxy','external_link','local_unregistered')),
  storage_key        text,
  url                text,
  filename           text NOT NULL,
  mime_type          text,
  bytes              bigint,
  sha256             text,
  duration_ms        bigint,
  width              int,
  height             int,
  fps                numeric(6,2),
  video_codec        text,
  audio_codec        text,
  bit_rate           bigint,
  container          text,
  keyframe_max_gap_s numeric(5,2),
  upload_state       text NOT NULL DEFAULT 'pending' CHECK (upload_state IN ('pending','uploading','completed','failed')),
  upload_part_data   jsonb,
  proxy_key          text,
  rights_record_id   int REFERENCES rights_record(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (kind NOT IN ('original','proxy') OR rights_record_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS match_video (
  id             serial PRIMARY KEY,
  match_id       int NOT NULL REFERENCES tg_match(id),
  media_asset_id int REFERENCES media_asset(id),
  label          text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- ── Sync, Gaps, Exclusions ──────────────────────────────────
CREATE TABLE IF NOT EXISTS sync_set (
  id         serial PRIMARY KEY,
  club_id    text NOT NULL REFERENCES tenant(id),
  match_id   int  NOT NULL REFERENCES tg_match(id),
  version    int  NOT NULL DEFAULT 1,
  created_by int  REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sync_anchor (
  id          serial PRIMARY KEY,
  club_id     text NOT NULL REFERENCES tenant(id),
  sync_set_id int  NOT NULL REFERENCES sync_set(id) ON DELETE CASCADE,
  period      int  NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('kickoff','period_end','resume')),
  video_ms    bigint NOT NULL,
  period_ms   bigint NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS media_gap (
  id          serial PRIMARY KEY,
  club_id     text NOT NULL REFERENCES tenant(id),
  sync_set_id int  NOT NULL REFERENCES sync_set(id) ON DELETE CASCADE,
  start_ms    bigint NOT NULL,
  end_ms      bigint NOT NULL,
  reason      text
);

CREATE TABLE IF NOT EXISTS media_exclusion (
  id             serial PRIMARY KEY,
  club_id        text NOT NULL REFERENCES tenant(id),
  sync_set_id    int  NOT NULL REFERENCES sync_set(id) ON DELETE CASCADE,
  start_video_ms bigint NOT NULL,
  end_video_ms   bigint NOT NULL,
  reason         text NOT NULL
);

-- ── Taxonomy & Templates ────────────────────────────────────
CREATE TABLE IF NOT EXISTS taxonomy_version (
  id         serial PRIMARY KEY,
  version    text NOT NULL UNIQUE,
  status     text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','frozen','retired')),
  frozen_at  timestamptz,
  frozen_by  int REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS taxonomy_term (
  id                  serial PRIMARY KEY,
  taxonomy_version_id int  NOT NULL REFERENCES taxonomy_version(id),
  code                text NOT NULL,
  kind                text NOT NULL CHECK (kind IN ('event','interval')),
  fields              jsonb NOT NULL DEFAULT '{}'::jsonb,
  label_en            text NOT NULL,
  label_ar            text NOT NULL,
  def_en              text NOT NULL,
  def_ar              text NOT NULL,
  sort_order          int  NOT NULL DEFAULT 0,
  UNIQUE (taxonomy_version_id, code)
);

CREATE TABLE IF NOT EXISTS tag_template (
  id         serial PRIMARY KEY,
  club_id    text NOT NULL REFERENCES tenant(id),
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tag_template_version (
  id                  serial PRIMARY KEY,
  club_id             text NOT NULL REFERENCES tenant(id),
  tag_template_id     int  NOT NULL REFERENCES tag_template(id),
  taxonomy_version_id int  NOT NULL REFERENCES taxonomy_version(id),
  version             int  NOT NULL DEFAULT 1,
  layout_json         jsonb NOT NULL,
  created_by          int  REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tag_template_id, version)
);

-- ── Passes & Coverage ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS tagging_pass (
  id                     serial PRIMARY KEY,
  club_id                text NOT NULL REFERENCES tenant(id),
  match_id               int  NOT NULL REFERENCES tg_match(id),
  user_id                int  NOT NULL REFERENCES users(id),
  purpose                text NOT NULL DEFAULT 'primary' CHECK (purpose IN ('primary','blind_second','trial')),
  blind                  boolean NOT NULL DEFAULT false,
  saw_other_pass         boolean NOT NULL DEFAULT false,
  saw_model_output       boolean NOT NULL DEFAULT false,
  tag_template_version_id int REFERENCES tag_template_version(id),
  media_asset_id         int REFERENCES media_asset(id),
  status                 text NOT NULL DEFAULT 'open' CHECK (status IN ('open','submitted','abandoned')),
  abandon_reason         text,
  created_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tg_coverage (
  id            bigserial PRIMARY KEY,
  club_id       text NOT NULL REFERENCES tenant(id),
  pass_id       int  NOT NULL REFERENCES tagging_pass(id),
  side          text NOT NULL CHECK (side IN ('own','opp')),
  period        int  NOT NULL,
  term_codes    text[] NOT NULL,
  coverage_kind text NOT NULL DEFAULT 'complete' CHECK (coverage_kind IN ('complete','sparse')),
  at            timestamptz NOT NULL DEFAULT now()
);

-- ── Annotations & Revisions ─────────────────────────────────
CREATE TABLE IF NOT EXISTS annotation (
  id            serial PRIMARY KEY,
  club_id       text NOT NULL REFERENCES tenant(id),
  match_id      int  NOT NULL REFERENCES tg_match(id),
  kind          text NOT NULL CHECK (kind IN ('event','interval')),
  origin        text NOT NULL CHECK (origin IN ('human','provider','model')),
  origin_ref    text,
  pass_id       int  REFERENCES tagging_pass(id),
  model_run_id  int,
  created_by    int  REFERENCES users(id),
  client_op_id  text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS annotation_revision (
  id                      serial PRIMARY KEY,
  annotation_id           int   NOT NULL REFERENCES annotation(id),
  rev                     int   NOT NULL,
  state                   text  NOT NULL DEFAULT 'active' CHECK (state IN ('active','rejected','withdrawn')),
  taxonomy_version_id     int   REFERENCES taxonomy_version(id),
  tag_template_version_id int   REFERENCES tag_template_version(id),
  media_asset_id          int   REFERENCES media_asset(id),
  sync_set_id             int   REFERENCES sync_set(id),
  video_ms                bigint NOT NULL,
  video_end_ms            bigint,
  period                  int,
  period_ms               bigint,
  period_end_ms           bigint,
  order_key               text,
  x                       numeric(5,2),
  y                       numeric(5,2),
  end_x                   numeric(5,2),
  end_y                   numeric(5,2),
  location_state          text  NOT NULL DEFAULT 'entered' CHECK (location_state IN ('entered','obscured','off_camera','not_applicable')),
  entry_frame             jsonb,
  term_code               text  NOT NULL,
  side                    text  NOT NULL CHECK (side IN ('own','opp')),
  qualifiers              jsonb NOT NULL DEFAULT '{}'::jsonb,
  participants            jsonb NOT NULL DEFAULT '{}'::jsonb,
  links                   jsonb NOT NULL DEFAULT '[]'::jsonb,
  context                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  defaults_applied        jsonb DEFAULT '[]'::jsonb,
  model_score             numeric(5,4),
  note                    text,
  reason                  text,
  created_by              int   REFERENCES users(id),
  supersedes              int   REFERENCES annotation_revision(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (annotation_id, rev)
);

-- ── QA & Counting ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS qa_decision (
  id                    bigserial PRIMARY KEY,
  club_id               text NOT NULL REFERENCES tenant(id),
  annotation_id         int  NOT NULL REFERENCES annotation(id),
  revision_id           int  NOT NULL REFERENCES annotation_revision(id),
  decision              text NOT NULL CHECK (decision IN ('accept','correct','reject','uncertain','escalate')),
  corrected_revision_id int  REFERENCES annotation_revision(id),
  reason_code           text,
  question              text,
  bulk                  boolean NOT NULL DEFAULT false,
  saw_model_output      boolean NOT NULL DEFAULT false,
  decided_by            int  NOT NULL REFERENCES users(id),
  decided_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS adjudication (
  id             serial PRIMARY KEY,
  club_id        text NOT NULL REFERENCES tenant(id),
  match_id       int  NOT NULL REFERENCES tg_match(id),
  annotation_ids int[] NOT NULL,
  question       text NOT NULL,
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  ruling         text,
  make_rule      boolean NOT NULL DEFAULT false,
  ruled_by       int  REFERENCES users(id),
  ruled_at       timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS qa_sample_policy (
  id         serial PRIMARY KEY,
  club_id    text NOT NULL REFERENCES tenant(id),
  rate       numeric(4,3) NOT NULL CHECK (rate >= 0 AND rate <= 1),
  kind       text NOT NULL DEFAULT 'all',
  signer_a   int  NOT NULL REFERENCES users(id),
  signer_b   int  NOT NULL REFERENCES users(id),
  signed_at  timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (signer_a <> signer_b)
);

CREATE TABLE IF NOT EXISTS qa_tolerance (
  id         serial PRIMARY KEY,
  club_id    text NOT NULL REFERENCES tenant(id),
  time_ms    int  NOT NULL DEFAULT 1500,
  dist_m     numeric(4,2) NOT NULL DEFAULT 3.00,
  created_by int  REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agreement_run (
  id              serial PRIMARY KEY,
  club_id         text NOT NULL REFERENCES tenant(id),
  match_id        int  NOT NULL REFERENCES tg_match(id),
  pass_a_id       int  NOT NULL REFERENCES tagging_pass(id),
  pass_b_id       int  REFERENCES tagging_pass(id),
  model_run_id    int,
  matcher_version text NOT NULL,
  tolerances      jsonb NOT NULL,
  results         jsonb NOT NULL,
  run_by          int  REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS counting_assignment (
  id          serial PRIMARY KEY,
  club_id     text NOT NULL REFERENCES tenant(id),
  match_id    int  NOT NULL REFERENCES tg_match(id),
  side        text NOT NULL CHECK (side IN ('own','opp')),
  period      int  NOT NULL,
  term_code   text NOT NULL,
  pass_id     int  NOT NULL REFERENCES tagging_pass(id),
  assigned_by int  REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS match_signoff (
  id        bigserial PRIMARY KEY,
  club_id   text NOT NULL REFERENCES tenant(id),
  match_id  int  NOT NULL REFERENCES tg_match(id),
  action    text NOT NULL CHECK (action IN ('sign','reopen')),
  scope     text NOT NULL DEFAULT 'all',
  reason    text,
  signed_by int  NOT NULL REFERENCES users(id),
  signed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_snapshot (
  id             bigserial PRIMARY KEY,
  club_id        text NOT NULL REFERENCES tenant(id),
  match_id       int  NOT NULL REFERENCES tg_match(id),
  rule           text NOT NULL DEFAULT 'qa_passed_v1',
  revision_ids   int[] NOT NULL,
  content_sha256 text NOT NULL,
  manifest       jsonb NOT NULL,
  created_by     int  REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS analysis_run (
  id                bigserial PRIMARY KEY,
  club_id           text NOT NULL REFERENCES tenant(id),
  match_id          int  NOT NULL REFERENCES tg_match(id),
  snapshot_id       int  REFERENCES event_snapshot(id),
  engine_version    text NOT NULL DEFAULT 'mz-metrics-ts@0.1',
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')),
  results           jsonb,
  supersedes_run_id int  REFERENCES analysis_run(id),
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- ── Taggers, Invites, Assignments ───────────────────────────
CREATE TABLE IF NOT EXISTS tagger_profile (
  id          serial PRIMARY KEY,
  user_id     int NOT NULL UNIQUE REFERENCES users(id),
  bio         text,
  languages   text[] DEFAULT '{}',
  calibration jsonb DEFAULT '{}'::jsonb,
  notes       text
);

CREATE TABLE IF NOT EXISTS tg_invite (
  id         serial PRIMARY KEY,
  club_id    text NOT NULL REFERENCES tenant(id),
  email      text NOT NULL,
  role       text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used       boolean NOT NULL DEFAULT false,
  created_by int  REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tg_assignment (
  id             serial PRIMARY KEY,
  club_id        text NOT NULL REFERENCES tenant(id),
  match_id       int  NOT NULL REFERENCES tg_match(id),
  user_id        int  NOT NULL REFERENCES users(id),
  role           text NOT NULL DEFAULT 'annotator',
  due_date       date,
  workload_hours numeric(5,2),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS squad_member (
  id       serial PRIMARY KEY,
  club_id  text NOT NULL REFERENCES tenant(id),
  user_id  int  REFERENCES users(id),
  name     text NOT NULL,
  name_ar  text NOT NULL,
  code     text NOT NULL,
  shirt    int,
  position text
);

-- ── AI Model Registry & Two-Signer Quality Gates ────────────
CREATE TABLE IF NOT EXISTS ai_model (
  id              serial PRIMARY KEY,
  club_id         text NOT NULL REFERENCES tenant(id),
  name            text NOT NULL,
  adapter         text NOT NULL DEFAULT 'test_replay',
  supported_terms text[] NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS qa_pending_signature (
  id         bigserial PRIMARY KEY,
  club_id    text NOT NULL REFERENCES tenant(id),
  kind       text NOT NULL CHECK (kind IN ('model_gate','model_threshold','sample_policy')),
  payload    jsonb NOT NULL,
  signer_id  int  NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_model_gate (
  id           serial PRIMARY KEY,
  club_id      text NOT NULL REFERENCES tenant(id),
  ai_model_id  int  NOT NULL REFERENCES ai_model(id),
  result       text NOT NULL CHECK (result IN ('passed','failed')),
  held_out_ref text NOT NULL CHECK (length(held_out_ref) >= 2),
  signer_a     int  NOT NULL REFERENCES users(id),
  signer_b     int  NOT NULL REFERENCES users(id),
  signed_at    timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (signer_a <> signer_b)
);

CREATE TABLE IF NOT EXISTS ai_model_threshold (
  id          serial PRIMARY KEY,
  club_id     text NOT NULL REFERENCES tenant(id),
  ai_model_id int  NOT NULL REFERENCES ai_model(id),
  metric      text NOT NULL,
  threshold   numeric(5,4) NOT NULL CHECK (threshold > 0 AND threshold <= 1),
  signer_a    int  NOT NULL REFERENCES users(id),
  signer_b    int  NOT NULL REFERENCES users(id),
  signed_at   timestamptz NOT NULL DEFAULT now(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (signer_a <> signer_b)
);

CREATE TABLE IF NOT EXISTS model_run (
  id             bigserial PRIMARY KEY,
  club_id        text NOT NULL REFERENCES tenant(id),
  match_id       int  NOT NULL REFERENCES tg_match(id),
  ai_model_id    int  NOT NULL REFERENCES ai_model(id),
  status         text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed')),
  stage          int  NOT NULL DEFAULT 0,
  stage_counters jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- ── Playlists ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS playlist (
  id              serial PRIMARY KEY,
  club_id         text NOT NULL REFERENCES tenant(id),
  name            text NOT NULL,
  decision_ref    text,
  analysis_run_id int  REFERENCES analysis_run(id),
  created_by      int  NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS playlist_item (
  id            serial PRIMARY KEY,
  club_id       text NOT NULL REFERENCES tenant(id),
  playlist_id   int  NOT NULL REFERENCES playlist(id) ON DELETE CASCADE,
  annotation_id int  REFERENCES annotation(id),
  ev_ref        text,
  copied_from   int  REFERENCES playlist(id),
  sort_order    int  NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS playlist_share (
  id          serial PRIMARY KEY,
  club_id     text NOT NULL REFERENCES tenant(id),
  playlist_id int  NOT NULL REFERENCES playlist(id) ON DELETE CASCADE,
  shared_with int  NOT NULL REFERENCES users(id),
  shared_by   int  NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS playlist_comment (
  id          bigserial PRIMARY KEY,
  club_id     text NOT NULL REFERENCES tenant(id),
  playlist_id int  NOT NULL REFERENCES playlist(id) ON DELETE CASCADE,
  user_id     int  NOT NULL REFERENCES users(id),
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ── View: v_annotation_current ──────────────────────────────
CREATE OR REPLACE VIEW v_annotation_current WITH (security_invoker = true) AS
SELECT DISTINCT ON (ar.annotation_id)
       ar.*,
       a.club_id AS tenant_club_id,
       a.match_id,
       a.kind AS annotation_kind,
       a.origin,
       a.origin_ref,
       a.pass_id,
       a.model_run_id,
       a.client_op_id
  FROM annotation_revision ar
  JOIN annotation a ON a.id = ar.annotation_id
 ORDER BY ar.annotation_id, ar.rev DESC;

-- ── Append-Only Triggers (25 tables in 0001 + media_derivative in 0003 = 26) ──
CREATE TRIGGER mz_ao_annotation_revision BEFORE UPDATE OR DELETE ON annotation_revision FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_qa_decision         BEFORE UPDATE OR DELETE ON qa_decision         FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_tg_coverage         BEFORE UPDATE OR DELETE ON tg_coverage         FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_counting_assignment BEFORE UPDATE OR DELETE ON counting_assignment FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_event_snapshot      BEFORE UPDATE OR DELETE ON event_snapshot      FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_tg_lineup           BEFORE UPDATE OR DELETE ON tg_lineup           FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_tg_timeline         BEFORE UPDATE OR DELETE ON tg_timeline         FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_tg_direction        BEFORE UPDATE OR DELETE ON tg_direction        FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_sync_set            BEFORE UPDATE OR DELETE ON sync_set            FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_sync_anchor         BEFORE UPDATE OR DELETE ON sync_anchor         FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_media_gap           BEFORE UPDATE OR DELETE ON media_gap           FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_media_exclusion     BEFORE UPDATE OR DELETE ON media_exclusion     FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_tg_match_status     BEFORE UPDATE OR DELETE ON tg_match_status     FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_tg_minors           BEFORE UPDATE OR DELETE ON tg_minors           FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_tenant_flag         BEFORE UPDATE OR DELETE ON tenant_flag         FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_qa_sample_policy    BEFORE UPDATE OR DELETE ON qa_sample_policy    FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_qa_tolerance        BEFORE UPDATE OR DELETE ON qa_tolerance        FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_agreement_run       BEFORE UPDATE OR DELETE ON agreement_run       FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_match_signoff       BEFORE UPDATE OR DELETE ON match_signoff       FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_tag_template_vers   BEFORE UPDATE OR DELETE ON tag_template_version FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_taxonomy_term       BEFORE UPDATE OR DELETE ON taxonomy_term       FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_ai_model_gate       BEFORE UPDATE OR DELETE ON ai_model_gate       FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_ai_model_threshold  BEFORE UPDATE OR DELETE ON ai_model_threshold  FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_qa_pending_sign     BEFORE UPDATE OR DELETE ON qa_pending_signature FOR EACH ROW EXECUTE FUNCTION mz_append_only();
CREATE TRIGGER mz_ao_audit_log           BEFORE UPDATE OR DELETE ON audit_log           FOR EACH ROW EXECUTE FUNCTION mz_append_only();
