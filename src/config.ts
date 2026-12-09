// Local user config ($REM_CONFIG_DIR/config.json), written by the web UI.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DIR = process.env.REM_CONFIG_DIR || join(homedir(), ".config", "reverse-engineer-marketing");
const FILE = join(DIR, "config.json");

export interface UserConfig {
  scrapecreatorsKey?: string;
  defaultEngine?: string;
  claudeModel?: string;
  claudeEffort?: string;
  codexModel?: string;
  codexEffort?: string;
  anthropicModel?: string;
  anthropicEffort?: string;
}

export function readConfig(): UserConfig {
  try {
    return existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as UserConfig) : {};
  } catch {
    return {};
  }
}

export function writeConfig(patch: UserConfig): UserConfig {
  const next = { ...readConfig(), ...patch };
  for (const [k, v] of Object.entries(next)) if (v === "" || v == null) delete (next as any)[k];
  mkdirSync(DIR, { recursive: true });
  writeFileSync(FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  chmodSync(FILE, 0o600);
  applyConfig(next, true);
  return next;
}

function setEnv(key: string, val: string | undefined, override: boolean): void {
  if (val && (override || !process.env[key])) process.env[key] = val;
  else if (override && !val) delete process.env[key];
}

/** Env vars win over the config file unless `override` (set from the UI just now). */
export function applyConfig(cfg = readConfig(), override = false): void {
  setEnv("SCRAPECREATORS_API_KEY", cfg.scrapecreatorsKey, override);
  setEnv("REM_DEFAULT_ENGINE", cfg.defaultEngine, override);
  setEnv("REM_CLAUDE_MODEL", cfg.claudeModel, override);
  setEnv("REM_CLAUDE_EFFORT", cfg.claudeEffort, override);
  setEnv("REM_CODEX_MODEL", cfg.codexModel, override);
  setEnv("REM_CODEX_EFFORT", cfg.codexEffort, override);
  setEnv("REM_ANTHROPIC_MODEL", cfg.anthropicModel, override);
  setEnv("REM_ANTHROPIC_EFFORT", cfg.anthropicEffort, override);
}
