// apps/web/tests/tenantFor.test.ts
import { describe, it, expect } from "vitest";
import { tenantFor, type ClubId } from "../lib/db/with-tenant.ts";
import { ROLES, type Role } from "../lib/tg/core.ts";

const REQUESTED_INPUTS = [
  { label: "undefined", value: undefined },
  { label: "GCLUB", value: "GCLUB" },
  { label: "TEST-000", value: "TEST-000" },
  { label: "garbage", value: "garbage" },
] as const;

// Roles authorized to enter TEST-000 per Developer Pack §5.2
const TEST_TENANT_ALLOWED_ROLES: Role[] = ["admin", "qa_lead", "annotator", "analyst"];

describe("tenantFor: Table-driven isolation test (Pack §5.2)", () => {
  // 8 roles x 4 requested inputs = 32 test cases
  const table: Array<{
    role: Role;
    requestedLabel: string;
    requestedValue: string | undefined;
    expected: ClubId;
    reason: string;
  }> = [];

  for (const role of ROLES) {
    for (const req of REQUESTED_INPUTS) {
      let expected: ClubId = "GCLUB";
      let reason = "Default tenant is GCLUB";

      if (req.value === "TEST-000") {
        if (TEST_TENANT_ALLOWED_ROLES.includes(role)) {
          expected = "TEST-000";
          reason = `Role '${role}' is authorized to enter TEST-000 when requested`;
        } else {
          expected = "GCLUB";
          reason = `Role '${role}' is NOT authorized to enter TEST-000; fail-closed to GCLUB`;
        }
      } else if (req.value === "garbage") {
        expected = "GCLUB";
        reason = "Malformed tenant string ('garbage') fails closed to GCLUB (Pack silent; ASSUMED §5)";
      } else if (req.value === "GCLUB") {
        expected = "GCLUB";
        reason = "Explicit request for GCLUB acts in GCLUB";
      } else if (req.value === undefined) {
        expected = "GCLUB";
        reason = "Omitted requested tenant defaults to GCLUB";
      }

      table.push({
        role,
        requestedLabel: req.label,
        requestedValue: req.value,
        expected,
        reason,
      });
    }
  }

  it("verifies matrix dimensions: 8 roles x 4 inputs = 32 test cases", () => {
    expect(table.length).toBe(32);
    expect(ROLES.length).toBe(8);
  });

  describe.each(table)(
    "Role '$role' with requested='$requestedLabel'",
    ({ role, requestedValue, expected, reason }) => {
      it(`evaluates to '${expected}' (${reason})`, () => {
        const user = { id: 1, email: `${role}@mezzala.test`, role };
        const result = tenantFor(user, requestedValue);
        expect(result).toBe(expected);
      });
    }
  );
});
