import { spawn } from "node:child_process";
import path from "node:path";

const v1RootRaw = process.env.KOMA_V1_ROOT?.trim();
if (!v1RootRaw) {
  console.error("KOMA_V1_ROOT is required: set it to the legacy v1 checkout root for E2E smoke tests.");
  process.exit(1);
}
const v1Root = path.resolve(v1RootRaw);
const port = process.env.PLAYWRIGHT_V1_PORT ?? "5174";
const mode = process.env.PLAYWRIGHT_V1_COMMAND ?? "preview";
const args =
  mode === "dev"
    ? [
        "run",
        "dev:vite",
        "--",
        "--host",
        "127.0.0.1",
        "--port",
        port,
        "--strictPort",
      ]
    : [
        "run",
        "preview",
        "--",
        "--host",
        "127.0.0.1",
        "--port",
        port,
        "--strictPort",
      ];
const command = process.platform === "win32" ? "cmd.exe" : "bun";
const commandArgs =
  process.platform === "win32" ? ["/d", "/s", "/c", ["bun", ...args].join(" ")] : args;

const child = spawn(command, commandArgs, {
  cwd: v1Root,
  env: {
    ...process.env,
    VITE_PLAYWRIGHT_WEB_ACCESS: "1",
  },
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
