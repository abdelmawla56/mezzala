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
- **Pack Source:** Developer Pack §2.3, §4.1 table, pages 75–77.
- **Lifecycle Statuses & Writing Points:**
  - `'setup'`: Written to `tg_match_status` upon initial match creation via `match.save`.
  - `'tagging'`: Written to `tg_match_status` upon the opening of the first tagging pass via `pass.open`.
  - `'in_review'`: Written to `tg_match_status` upon submission of a pass via `pass.submit`.
  - `'signed'`: Written to `match_signoff` and `tg_match_status` by `qa_lead` upon signing off the match.
  - `'reopened'`: Written to `match_signoff` and `tg_match_status` by `qa_lead` when reopening a signed match.
- **Append-Only Immutability:** Each status transition inserts a new record into `tg_match_status` with `created_at = NOW()`. Current match status is resolved as the latest record ordered by `id DESC`.

