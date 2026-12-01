#!/usr/bin/env node
/**
 * scripts/test-env-up.mjs
 * Brings up the isolated test environment from a stopped state:
 * 1. Starts Docker db & minio
 * 2. Runs db:test:reset (drops/recreates mezzala_test, applies migrations, seeds, ensures mezzala-media-test bucket)
 * 3. Starts worker-test service from infra/docker-compose.yml (--profile test)
 * 4. Clears stale .next and starts dev:test on port 3601 in background, waiting until ready
 */

import { execSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, rmSync, openSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(webDir, "../..");
const pidFile = path.resolve(webDir, ".test-server.pid");
const logFile = path.resolve(webDir, ".test-server.log");
const rawCompose = path.resolve(repoRoot, "infra/docker-compose.yml");
const isWin = process.platform === "win32";
const composeFile = isWin
  ? rawCompose.replace(/^([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`).replace(/\\/g, "/")
  : rawCompose;
const dockerCmd = isWin ? "wsl docker" : "docker";

function killIfRunning() {
  if (!existsSync(pidFile)) return;
  try {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (pid > 0) {
      if (process.platform === "win32") {
        execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore" });
      } else {
        process.kill(-pid, "SIGTERM");
      }
    }
  } catch {}
  try { rmSync(pidFile, { force: true }); } catch {}
}

async function run() {
  console.log("=== test:env:up (Starting Isolated Test Environment) ===");
  killIfRunning();

  console.log("1. Starting Docker db & minio...");
  execSync(`${dockerCmd} compose -f "${composeFile}" up -d db minio`, { stdio: "inherit" });

  console.log("2. Running db:test:reset...");
  execSync(`node scripts/db-test-reset.mjs`, { stdio: "inherit", cwd: webDir });

  console.log("3. Starting worker-test (--profile test)...");
  try { execSync(`${dockerCmd} rm -f mezzala-worker-test`, { stdio: "ignore" }); } catch {}
  execSync(`${dockerCmd} compose -f "${composeFile}" --profile test up -d worker-test`, { stdio: "inherit" });

  console.log("4. Clearing stale .next-test and launching dev:test on port 3601...");
  rmSync(path.resolve(webDir, ".next-test"), { recursive: true, force: true });
  const outFd = openSync(logFile, "w");
  const child = spawn("node", ["scripts/dev-test.mjs"], {
    cwd: webDir,
    detached: true,
    stdio: ["ignore", outFd, outFd],
  });
  child.unref();
  writeFileSync(pidFile, String(child.pid));

  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const remaining = Math.max(1000, Math.min(5000, deadline - Date.now()));
      const res = await fetch("http://localhost:3601/api/media", {
        signal: AbortSignal.timeout(remaining),
      });
      if (res.status === 401) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!ready) {
    throw new Error(`Test server on port 3601 did not become ready within 60s. Check ${logFile}`);
  }
  console.log(`=== test:env:up ready (port=3601, pid=${child.pid}, db=mezzala_test, bucket=mezzala-media-test) ===`);
}

run().catch((err) => {
  console.error("test:env:up failed:", err.message);
  process.exit(1);
});
