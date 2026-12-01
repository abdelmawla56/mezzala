import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, copyFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 });
afterAll(async () => { await pool.end(); });

const webDir = path.resolve(__dirname, "..");

describe("Round 1b Cluster E: Test-env safety", () => {
  it("E1: db-seed.mjs refuses to run unless DATABASE_URL_OWNER names mezzala_test", () => {
    const res = spawnSync("node", ["scripts/db-seed.mjs"], {
      cwd: webDir,
      encoding: "utf8",
      env: {
        ...process.env,
        MZ_ENV_FILE: ".env.test.local",
        DATABASE_URL_OWNER: "postgres://mezzala:secret@localhost:5442/mezzala_gclub",
        DATABASE_URL: "postgres://mezzala:secret@localhost:5442/mezzala_test",
      },
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr + res.stdout).toMatch(/mezzala_test/i);
  });

  it("E2: db-seed.mjs never falls back to DATABASE_URL when DATABASE_URL_OWNER is missing", () => {
    const tmpDir = mkdtempSync(path.join(webDir, ".tmp-env-"));
    const relEnv = path.relative(webDir, path.join(tmpDir, ".env.notest"));
    try {
      writeFileSync(
        path.join(tmpDir, ".env.notest"),
        "DATABASE_URL=postgres://mezzala:secret@localhost:5442/mezzala_test\n",
        "utf8"
      );
      const cleanEnv = { ...process.env };
      delete cleanEnv.DATABASE_URL_OWNER;
      const res = spawnSync("node", ["scripts/db-seed.mjs"], {
        cwd: webDir,
        encoding: "utf8",
        env: {
          ...cleanEnv,
          MZ_ENV_FILE: relEnv,
          DATABASE_URL: "postgres://mezzala:secret@localhost:5442/mezzala_test",
        },
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr + res.stdout).toMatch(/DATABASE_URL_OWNER/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("E3: db-test-reset.mjs aborts unless effective S3_BUCKET is exactly mezzala-media-test", () => {
    const tmpDir = mkdtempSync(path.join(webDir, ".tmp-reset-"));
    const relEnv = path.relative(webDir, path.join(tmpDir, ".env.badbucket"));
    try {
      writeFileSync(
        path.join(tmpDir, ".env.badbucket"),
        [
          "DATABASE_URL_OWNER=postgres://mezzala:secret@localhost:5442/mezzala_test",
          "S3_BUCKET=mezzala-media",
        ].join("\n"),
        "utf8"
      );
      const res = spawnSync("node", ["scripts/db-test-reset.mjs"], {
        cwd: webDir,
        encoding: "utf8",
        env: {
          ...process.env,
          MZ_TEST_ENV_FILE: relEnv,
          S3_BUCKET: "mezzala-media",
        },
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr + res.stdout).toMatch(/mezzala-media-test/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("E4: vitest.setup.ts throws before any test loads when .env.test.local is missing", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mz-vitest-setup-"));
    try {
      copyFileSync(path.join(webDir, "vitest.setup.ts"), path.join(tmpDir, "vitest.setup.ts"));
      const res = spawnSync(
        process.platform === "win32" ? "npx.cmd" : "npx",
        ["tsx", path.join(tmpDir, "vitest.setup.ts")],
        {
          cwd: webDir,
          encoding: "utf8",
          shell: process.platform === "win32",
        }
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr + res.stdout).toMatch(/\.env\.test\.local/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("E5: db-seed.mjs does not reset a frozen taxonomy_version status", async () => {
    const orig = await pool.query(
      `SELECT status FROM taxonomy_version WHERE version = 'mz-pilot-v0.1'`
    );
    expect(orig.rows.length).toBe(1);
    const origStatus = orig.rows[0].status;
    try {
      await pool.query(
        `UPDATE taxonomy_version SET status = 'frozen' WHERE version = 'mz-pilot-v0.1'`
      );
      const res = spawnSync("node", ["scripts/db-seed.mjs"], {
        cwd: webDir,
        encoding: "utf8",
        env: {
          ...process.env,
          MZ_ENV_FILE: ".env.test.local",
        },
      });
      expect(res.status).toBe(0);
      const after = await pool.query(
        `SELECT status FROM taxonomy_version WHERE version = 'mz-pilot-v0.1'`
      );
      expect(after.rows[0].status).toBe("frozen");
    } finally {
      await pool.query(
        `UPDATE taxonomy_version SET status = $1 WHERE version = 'mz-pilot-v0.1'`,
        [origStatus]
      );
    }
  });
});
