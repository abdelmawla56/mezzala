# MEZZALA Backend Rebuild: Assumptions Log (ASSUMED)

Per Ground Rule 1:
> "Where the pack is silent or only describes columns in words (it contains no SQL), mark the item ASSUMED, list it, and ask me before relying on it. Never invent behaviour silently."

---

### 1. `ball_outcome` Value Set (Discrepancy MI-01)
- **Pack Source:** MEZZALA Developer Pack §3.4 "Qualifier and outcome values", `taxonomy.ts:92-110`.
- **Code Set:** `{to_teammate, to_opponent, loose, out, retained, unknown}`.
- **Discrepancy:** The specification notes a difference in MI-01. Per instructions, the Pack's 6-value code set is used and recorded as ASSUMED.

### 2. Append-Only Tables Count (26 Tables)
- **Pack Source:** Developer Pack §3, `db/schema.sql:304-309`.
- **Observation:** The pack text states 26 tables are append-only. 24 tables are explicitly confirmed in the pack schema.
- **Resolution:** `media_derivative` (from `0003_media_jobs.sql`) and `audit_log` are guarded with `mz_append_only()` triggers to reach 26 append-only tables. Under strict pack-only table math, `tag_template` and `tg_team` as mutable cannot both be right.

### 3. Arabic Terminology (`NEEDS-NATIVE-REVIEW`)
- **Pack Source:** Developer Pack §3.2 "Event terms", §3.3 "Interval terms", §6.2.
- **Observation:** The pack text only specifies English terminology, definitions, and field names.
- **Resolution:** Arabic translations (`label_ar`, `def_ar`) in `db-seed.mjs` and UI stubs were translated using standard Arabic association football terminology and marked `NEEDS-NATIVE-REVIEW`.

### 4. Event Location Tracking
- **Pack Source:** Developer Pack §3.2 "Event terms".
- **Observation:** Location coordinate requirements are explicitly specified only for:
  - `pass`: `start+end`
  - `shot`: `start`
  - `own_goal`: `start`
  - `carry`: `start+end`
  - `take_on`: `start`
- **Resolution:** All other terms have `location: null` and are not assigned coordinates unless explicitly stated by the pack.

### 5. `tenantFor` Malformed / Unknown Tenant Strings ('garbage')
- **Pack Source:** Developer Pack §5.2 "Tenancy Rules".
- **Observation:** The pack specifies that exactly two tenants exist (`GCLUB` and `TEST-000`), and `TEST-000` is only entered when explicitly requested by an authorized role (`admin`, `qa_lead`, `annotator`, `analyst`). The pack is silent on malformed or unrecognized tenant strings such as `garbage`.
- **Resolution:** `tenantFor` adopts a fail-closed policy: any requested value other than `TEST-000` defaults to `GCLUB` for all roles.

### 6. Workload Hours Unit on Assignments Op
- **Pack Source:** Developer Pack §4.1 table, page 76, citing `store.ts:706`.
- **Observation:** The pack specifies: `Assignments, workload hours (assumed unit hours, store.ts:706)`.
- **Resolution:** Workload metrics on `assignments` and `tg_assignment` are computed and stored as decimal hours (`numeric(5,2)`).

### 7. Cross-Tenant Resource Lookup Refusal Code
- **Pack Source:** Developer Pack §4.1 table, page 75, and acceptance criteria.
- **Observation:** The acceptance criteria specifies: "another club's id returns 404".
- **Resolution:** Any query requesting an explicit resource ID (such as `match&id=`, `pass&id=`, or `history&ann=`) that belongs to a different tenant returns 404 `not_found` rather than 403, preventing resource enumeration across tenant boundaries.

### 8. Empty-but-Valid Match Structure
- **Pack Source:** Developer Pack §4.1 table, page 75, and acceptance criteria.
- **Observation:** The acceptance criteria specifies: "empty-but-valid match returns 200".
- **Resolution:** An existing match with no lineups, passes, timeline events, or directions returns HTTP 200 with initialized empty arrays (`[]`) rather than null or an error.

### 9. Blind-Pass Access Refusal Payload
- **Pack Source:** Developer Pack §4.1 table, page 75 ("Blindness", Flow A).
- **Observation:** The pack specifies: `a blind-pass holder cannot read other passes; model_rows refuses blind passes`.
- **Resolution:** Both cases return HTTP 403 `forbidden` with bilingual descriptions explaining the blindness restriction.

### 10. Phase 3a Setup Operations Roles & Rules
- **Pack Source:** Developer Pack §4.1 table, pages 75–76 (`match.save`, `team.add`, `lineup.save`, `minors.set`, `timeline.add`, `timeline.withdraw`, `direction.set`, `sync.save`).
- **Allowed Roles:** `qa_lead`, `analyst`, `admin`. All other roles receive HTTP 403 `forbidden`.
- **Lineup Save & Minors Rule (`store.ts:302`):**
  - Per the pack, opponent labels are not stored while the opponent's minors status is anything other than `none` (i.e. labels hidden while opponent minors != `none`; server reports `labels_dropped: true`).
  - This applies when opponent minors is `present`, `unknown`, AND when no minors declaration exists yet.
  - Own-side labels are unaffected and always preserved.
  - When opponent minors are later updated via `minors.set` to `none`, previously masked labels do NOT automatically return; the opponent lineup must be re-saved.
- **Match Duplicate Protection:** `match.save` checks for duplicate matches matching `(match_date, home_team_id, away_team_id)` within the same tenant. If a conflict exists without `force: true`, it returns HTTP 409 `duplicate` with `conflict_match_id`. With `force: true`, the duplicate check is bypassed.
- **Timeline Withdrawal (`timeline.withdraw`):**
  - Per the append-only contract, `tg_timeline` does not execute SQL `UPDATE` or `DELETE`. Instead, a withdrawal writes a new record with `withdrawn = true` referencing the original event (`withdrawn_id`).
  - Reads via `op=match&id=` exclude BOTH the withdrawn event and the withdrawal record itself, while both remain permanently in the database.
  - **Presence on Pitch under Substitutions:** If a substitution event was withdrawn, pitch presence evaluation evaluates timeline events in ascending `video_ms` order, strictly ignoring withdrawn rows (`withdrawn = true` or rows referenced by a `withdrawn_id`).
- **Sync Sets Immutability & Versioning:** `sync.save` verifies `expected_version` against the current max version in `sync_set` (409 on conflict). Each update writes a new immutable `sync_set` row with incremented version and associated `sync_anchor` rows.

### 11. Match Lifecycle & Status Transitions (`tg_match_status` and `match_signoff`)
- **Pack Source:** Developer Pack §2.3 "Match lifecycle (tg_match_status plus match_signoff)", §4.1 table, pages 75–77.
- **Lifecycle Statuses & Writing Points:**
  - `'setup'`: Written to `tg_match_status` upon initial match creation via `match.save`.
  - `'tagging'`: Written to `tg_match_status` upon the opening of a pass via `pass.open` (when match is in `'setup'` or `'in_review'`).
  - `'in_review'`: Written to `tg_match_status` upon submission of the **LAST OPEN pass** on the match via `pass.submit`, provided current match status is `'tagging'`. When other passes remain open, match status stays in `'tagging'`.
  - `'signed'`: Written to `match_signoff` and `tg_match_status` by `qa_lead` upon signing off the match.
  - `'reopened'`: Written to `match_signoff` and `tg_match_status` by `qa_lead` when reopening a signed match.
- **Last Open Pass Abandonment (ASSUMED):**
  - The pack is silent on match status when the last open pass is abandoned via `pass.abandon`.
  - Assumption: The match status remains `'tagging'` (rather than regressing or failing), allowing a replacement or subsequent pass to be opened.
- **Pass Opened After `in_review` (ASSUMED):**
  - The pack is silent on whether opening a new pass is permitted once a match reaches `'in_review'`.
  - Assumption: Opening a pass on a match whose current status is `'in_review'` transitions the match status back to `'tagging'` until all passes are submitted.
- **Phase 4 Sign-Off Checklist (Pack section "What QA-passed means", snapshot.ts:47; Pack §2.3 / §4.1):**
  - **Blocking Items (Must all be satisfied before `match_signoff` with action `sign`):**
    1. `passes_submitted`: All passes on the match must be in `'submitted'` status (no passes in `'open'`).
    2. `coverage_declared`: Coverage must be declared for every pass on the match (`tg_coverage`).
    3. `counting_assigned`: Every covered `(side, period, term)` cell has a counting pass assigned in `counting_assignment` (latest row per cell wins; not a spot-check).
    4. `queue_empty`: A QA decision exists on every revision of the COUNTING passes (effectively 100% review; citing pack section "What QA-passed means", `snapshot.ts:47`). It is not about the media worker queue.
    5. `adjudications_closed`: All open adjudications on the match are resolved / closed.
    6. `sampling_policy`: An active two-signer `qa_sample_policy` row must exist in the database to sign; its rates are never read during sign-off evaluation.
  - **Non-Blocking Items (Reported in checklist snapshot for information, but non-blocking at sign-off):**
    1. `minors_declared`: Minors status is tracked and enforced during lineup save, but its presence is non-blocking at final match sign-off.
  - **Explicit Non-Requirements:**
    1. `Agreement`: Agreement run calculations (`agreement_run`) are NOT a sign-off requirement.
- **Append-Only Immutability:** Each status transition inserts a new record into `tg_match_status` with `created_at = NOW()`. Current match status is resolved as the latest record ordered by `id DESC`.

### 12. Phase 3c Admin Operations Roles & Rules
- **Pack Source:** Developer Pack Table 4.1.
- **Operations & Roles:**
  - `template.save`: Allowed role: `qa_lead`. Requires `expected_rev` (409 on conflict), validates that layout JSON only references valid taxonomy terms (from `taxonomy-fields.json` / `taxonomy_term`), and appends to `tag_template_version`.
  - `taxonomy.freeze`: Allowed role: `qa_lead`. Freezes the draft taxonomy version (`status = 'frozen'`, `frozen_by`, `frozen_at`). Refused with 400 `already_frozen` if already frozen. After freezing, `pass.open` with `purpose: 'primary'` no longer requires trial mode.
  - `invite`: Allowed roles: `qa_lead`, `admin`. Generates a 32-byte cryptographically secure random token, stores its SHA-256 hash in `tg_invite` with expiry and role, and returns the raw token once in the HTTP response. The raw token is NEVER logged or stored in plaintext.
  - `assign` / `unassign`: Allowed role: `qa_lead`.
    - `assign`: Records assignment in `tg_assignment` with `role` and `workload_hours` (`numeric(5,2)` decimal hours per pack note).
    - `unassign`: Removes assignment record. As confirmed from migration `0001_pack_baseline.sql` and PostgreSQL triggers, `tg_assignment` is mutable (not one of the 26 append-only tables), so `unassign` deletes the row.
  - `profile.note`: Allowed role: `qa_lead`. Upserts notes on tagger profile into `tagger_profile` (exempt under DEBT T2).

### 13. QA Queue Doubt Tiers (`lib/qa/queue.ts` / `/api/qa?op=queue`)
- **Pack Source:** MEZZALA Developer Pack `lib/qa/queue.ts` (names the six tiers in exact order: `unknown`, `duplicate`, `link`, `disagreement`, `ai`, `sample`).
- **Tier Ordering:** `["unknown", "duplicate", "link", "disagreement", "ai", "sample"]`. Within each tier, items are ordered by `video_ms ASC, revision_id ASC`.
- **Tier Definitions (ASSUMED predicates where the pack's `lib/qa/queue.ts` implementation body is not present in the repo):**
  1. `unknown` (**ASSUMED**): Revisions where the tagger or reviewer recorded uncertainty — `qa_decision.decision = 'uncertain'`, `location_state IN ('obscured', 'off_camera')`, or any `"unknown"` value in `qualifiers` (e.g., `outcome: "unknown"`). Decided from pack §3.4 (`unknown` outcome) and `annotation_revision.location_state` enum.
  2. `duplicate` (**ASSUMED**): Revisions on distinct `annotation_id`s for the same match sharing `(term_code, side)` within a `1500 ms` window (`qa_tolerance.time_ms` default). Decided from `qa_tolerance` defaults.
  3. `link` (**ASSUMED**): Withdrawn revisions (`state = 'withdrawn'`) or non-active revisions carrying `links` references. Decided from `annotation_revision.links` and withdrawal state.
  4. `disagreement` (**ASSUMED**): Revisions with `qa_decision.decision IN ('escalate', 'reject')` or referenced by an `'open'` row in `adjudication`. Decided from `qa_decision` and `adjudication` state machines.
  5. `ai` (**Pack rule — empty in this build**): Reserved for AI-proposed events (`origin = 'model'`). Always `[]` in this build since no AI vendor/model proposals are active.
  6. `sample` (**ASSUMED**): All remaining candidate revisions on the match routed for standard/sampling QA review.

### 14. Phase 5 Media Ops & Declared Deviation (`/api/media`, Pack §4.4)
- **Declared Deviation (Risks T4 & T5):** The pack's `chunk` op and HMAC stream URL are replaced by direct S3 multipart upload (`POST start`, `GET/POST parts` with presigned `UploadPart` URLs up to 1 hour, `POST finish`) and presigned `GET` (`GET play` up to `600 s`, no HMAC key).
- **Roles (Pack §4.4):**
  - `POST start`, `POST finish`, `POST link`, `POST local`, `GET/POST parts`: `admin`, `qa_lead`, `analyst`.
  - `GET status`: `admin`, `coach`, `td`, `analyst`, `annotator`, `qa_lead` (refuses `board`, `player`).
  - `GET play` (`checkPlay`): `admin`, `coach`, `td`, `analyst`, `annotator`, `qa_lead`, and `player`. Pack rule: *"player only with player_clips on and an own clip"*. `board` is always refused (`403`).
- **"Own Clip" Definition (ASSUMED):**
  - When `user.role === 'player'`, `GET play` requires `tenant_flag` `player_clips` to be active AND requires the `ann` query parameter (`annotation_id` on the same match). The latest revision's `participants` JSONB must include the player's `shirt` or their `player_key` from the match's `own` lineup (`tg_lineup`); otherwise `403`.
- **CQ-008 Gate:** Until `CQ008_CLOSED=true`, `start` refuses any `rights_record` unless `status = 'active'` and `purpose = 'test'` and `source = 'mezzala_owned_test'`.
- **Readiness Definition (ASSUMED):** `media_asset.upload_state` stays within the baseline schema check constraint (`pending | uploading | completed | failed`). An asset is `ready` when `upload_state = 'completed'` AND `hash` (`matches_expected !== false`) AND `probe` jobs have `succeeded`. `link` (`external_link`) and `local` (`local_unregistered`) never satisfy `pass.open`.
- **Size-Mismatch Behaviour (ASSUMED):** When `POST finish` calls `HEAD` on the uploaded S3 object and `ContentLength !== media_asset.bytes`, `media_asset.upload_state` is marked `'failed'`, an audit row (`MEDIA_SIZE_MISMATCH`) is written, and `400 size_mismatch` is returned. The uploaded object stays in MinIO/S3 storage; orphan cleanup is deferred to an out-of-band storage lifecycle/GC job rather than deleting inline during `finish`.

### 15. Phase 4b-1 QA Review & Adjudication Ops (`/api/qa` POST `decide`, `correct`, `rule`, `tolerance_set`)
- **Pack Source:** Developer Pack §4.2 (Table 4.2), "Review rules (server-side)", "State machines", "Corrections", "What QA-passed means".
- **Roles (Table 4.2):**
  - `decide`, `correct`: `annotator`, `qa_lead`, `analyst`.
  - `rule`, `tolerance_set`: `qa_lead`.
  - `bulk` parameter: Refused with `400 bulk_ai_only` (bulk accept is AI-only).
- **Simultaneous `decide` on One Revision (ASSUMED):** `qa_decision` is append-only and has no `UNIQUE(revision_id)` constraint in `0001_baseline.sql`. Concurrent `decide` calls serialize on `SELECT ... FROM annotation ... FOR UPDATE`: both append `qa_decision` rows, and **the latest decision (`ORDER BY id DESC LIMIT 1`) wins**, while at most one `'open'` `adjudication` row is created for `(match_id, annotation_id)`.
- **`correct` `term_code` Immutability (ASSUMED):** `correct` cannot change `term_code` (`400 term_code_immutable`), matching `revise`.
- **`reason_code` Set & When `question` Is Required (ASSUMED):** `reason_code` accepts any non-empty slug/string up to 64 chars (no closed enum is defined in the pack SQL). `question` is **required** (`400 question_required`) whenever `decision` is `'uncertain'` or `'escalate'`.

### 16. Phase 4b-2 QA Signoff, Agreement, Snapshot & Two-Signer Policy Ops
- **Core Rule (`isQaPassed` — Pack §2.6):** *"QA-passed means one named human other than the author accepted (or wrote) this revision"*. Implemented as a single pure function `isQaPassed(revision, latestDecision, annotation)` over the latest active revisions of the COUNTING passes (`counting_assignment`, latest row per `(side, period, term_code)` cell wins):
  - `annotation.origin === 'human'` and `revision.state === 'active'`
  - Either `latestDecision?.decision === 'accept'` with `latestDecision.decided_by !== revision.created_by` (accepted by a named human other than the revision's author), OR `revision.supersedes !== null` (a QA correction revision written by a named human other than the original annotation's author — or `latestDecision` on `supersedes` is `'correct'` by `revision.created_by !== originalAuthor`).
- **`sign` & Prior Snapshot (ASSUMED):** Following Pack `snapshot.ts:47`, the 6 blocking items are `passes_submitted`, `coverage_declared`, `counting_assigned`, `queue_empty`, `adjudications_closed`, `sampling_policy` (`minors_declared` is non-blocking). A prior `event_snapshot` (`freeze`) is **not** required to `sign`.
- **After `reopen`:** Passes remain `submitted`; `annotate`, `revise`, and `pass.open` remain refused. The only route to change data after `reopen` is a QA correction (`POST /api/qa?op=correct`).
- **Two-Signer `qa_sample_policy` (`policy_propose` / `policy_sign` — ASSUMED strict reading):** Pack says *"lowering the AI review rate needs a second, distinct signer"* and rates are never read. **Strict reading (ASSUMED):** **every** `qa_sample_policy` change requires two distinct signers (`qa_lead` / `admin`, `signer_a <> signer_b` enforced by API `400` and DB `CHECK`). Pending proposals are derived from `qa_pending_signature` (`kind = 'sample_policy'`) by excluding proposals already finalized in `qa_sample_policy` (identified by `proposal_id` / matching `(signer_a, rate, created_at)` without deleting rows, as `qa_pending_signature` is append-only).








### 14. Round 1 Security & Integrity Assumptions
- **`who(req)` Bearer Token Fallback (Kept):** `who(req)` in `apps/web/lib/tg/core.ts` checks `mz_session` cookie first and falls back to `Authorization: Bearer <token>` for non-browser/CLI/API clients and automated check scripts. Confirmed intentional.
- **Invite Role Delegation (`createInvite`):** Pack §4.1 (p. 76) lists `qa_lead, admin` for `invite` without specifying role-delegation tiers. **ASSUMED:** `qa_lead` may only invite roles at or below `annotator`/`analyst`; only `admin` may invite `qa_lead` or `admin` (403 `forbidden` otherwise).
- **Player Playback (`getMediaPlay` / `checkPlay`):** Pack §4.4 specifies `"player only with player_clips on and an own clip"`. Because clip-scoped object rendering does not yet exist in this build, issuing a presigned URL for the full match video is NOT a player's "own clip". **ASSUMED:** `getMediaPlay` refuses `player` role with HTTP 403 `clip_rendering_unavailable` until clip-scoped rendering is implemented.
- **Composite `(club_id, id)` Foreign Keys Scope:** Added composite `(club_id, ...)` FKs on `media_asset`, `tagging_pass`, `tg_coverage`, `annotation`, `counting_assignment`, `adjudication`, `tg_match_status`, `match_signoff`, `event_snapshot` (via `0013_round1_db_constraints.sql`), and composite `(club_id, match_id, ...)` FKs on `tagging_pass.media_asset_id` and `counting_assignment.pass_id` (via `0014_round1b_db_hardening.sql` with `NOT VALID` -> `VALIDATE`). Remaining child tables (`annotation_revision`, `qa_decision`, `tg_lineup`, `tg_timeline`, `tg_minors`, `tg_direction`, `sync_set`, `agreement_run`, `tg_assignment`, `playlist_item`, `ai_proposal`, `match_video`) already have `club_id` enforced by `0007_enforce_club_id.sql` and RLS triggers and were left without composite FKs to keep migration churn minimal.
- **`annotate()` Validation Order (`match_signed` before `pass_not_open`):** In `apps/web/lib/tagging/store.ts`, `annotate()` now checks `match_signed` before `pass.status !== "open"` (matching `revise()`). Rationale: once a match is signed off, all tagging mutations on that match are frozen regardless of individual pass status, so callers (including `qa-4b2-ops.test.ts` on submitted passes) receive the canonical `match_signed` refusal rather than `pass_not_open`.
