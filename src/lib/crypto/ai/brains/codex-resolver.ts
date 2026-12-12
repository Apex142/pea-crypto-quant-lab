import fs from "fs";
import os from "os";
import path from "path";

/**
 * Resolves the local Codex CLI executable across Windows & Unix safely without shell:true.
 * Priority:
 * 1) Explicit CODEX_PATH environment variable
 * 2) User-local Codex Desktop / sandbox binary (~/.codex/.sandbox-bin/codex.exe)
 * 3) User-local Codex plugin binary (~/.codex/plugins/.plugin-appserver/codex.exe)
 * 4) Global npm @openai/codex JS entry point
 * 5) PATH fallback ("codex")
 */
export function resolveCodexExecutable(args: string[]): { command: string; args: string[]; foundLocal: boolean } {
  const explicit = process.env.CODEX_PATH?.trim();
  if (explicit && fs.existsSync(explicit)) {
    return { command: explicit, args, foundLocal: true };
  }

  const home = os.homedir();
  if (process.platform === "win32") {
    const winBinaries = [
      path.join(home, ".codex", ".sandbox-bin", "codex.exe"),
      path.join(home, ".codex", "plugins", ".plugin-appserver", "codex.exe"),
    ];
    for (const bin of winBinaries) {
      if (fs.existsSync(bin)) {
        return { command: bin, args, foundLocal: true };
      }
    }

    const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
    const npmJs = path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
    if (fs.existsSync(npmJs)) {
      return { command: process.execPath, args: [npmJs, ...args], foundLocal: true };
    }
  } else {
    const unixBinaries = [
      path.join(home, ".codex", ".sandbox-bin", "codex"),
      "/usr/local/bin/codex",
      "/opt/homebrew/bin/codex",
    ];
    for (const bin of unixBinaries) {
      if (fs.existsSync(bin)) {
        return { command: bin, args, foundLocal: true };
      }
    }
  }

  return { command: "codex", args, foundLocal: false };
}

export function isLocalCodexAvailable(): boolean {
  if (process.env.VERCEL === "1" || process.env.AWS_LAMBDA_FUNCTION_NAME) return false;
  return resolveCodexExecutable([]).foundLocal;
}
