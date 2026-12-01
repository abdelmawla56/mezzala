#!/usr/bin/env node
/**
 * scripts/test-env-down.mjs
 * Stops the isolated test server on port 3601 and the worker-test container.
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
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

console.log("=== test:env:down (Stopping Isolated Test Environment) ===");

if (existsSync(pidFile)) {
  try {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (pid > 0) {
      if (isWin) {
        execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore" });
      } else {
        process.kill(-pid, "SIGTERM");
      }
      console.log(`   Stopped dev:test server (pid=${pid})`);
    }
  } catch {}
  rmSync(pidFile, { force: true });
}
rmSync(logFile, { force: true });

let cleanupFailed = false;
try {
  execSync(`${dockerCmd} compose -f "${composeFile}" --profile test stop worker-test`, { stdio: "inherit" });
  execSync(`${dockerCmd} compose -f "${composeFile}" --profile test rm -f worker-test`, { stdio: "inherit" });
} catch {
  try {
    execSync(`${dockerCmd} rm -f mezzala-worker-test`, { stdio: "inherit" });
  } catch {
    cleanupFailed = true;
  }
}

if (cleanupFailed) {
  console.error("test:env:down failed to stop/remove mezzala-worker-test");
  process.exit(1);
}

console.log("=== test:env:down complete ===");
