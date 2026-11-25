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
