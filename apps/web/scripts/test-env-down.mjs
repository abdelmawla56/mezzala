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
const pidFile = path.resolve(webDir, ".test-server.pid");
const logFile = path.resolve(webDir, ".test-server.log");
const composeFile = "/mnt/c/Users/YOUSSEF/Desktop/clip/mezzala/infra/docker-compose.yml";

console.log("=== test:env:down (Stopping Isolated Test Environment) ===");

if (existsSync(pidFile)) {
  try {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (pid > 0) {
      if (process.platform === "win32") {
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

try {
  execSync(`wsl docker compose -f "${composeFile}" --profile test stop worker-test`, { stdio: "inherit" });
  execSync(`wsl docker compose -f "${composeFile}" --profile test rm -f worker-test`, { stdio: "inherit" });
} catch {}
try { execSync(`wsl docker rm -f mezzala-worker-test`, { stdio: "ignore" }); } catch {}

console.log("=== test:env:down complete ===");
