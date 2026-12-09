// Report writers. "claude-code" and "codex" run the locally installed CLIs,
// so the report is billed to the user's Claude or ChatGPT subscription, not an
// API key. API keys are stripped from their env so the subscription login wins.
import Anthropic from "@anthropic-ai/sdk";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DEFAULT_EFFORT, DEFAULT_MODEL, normalizeClaudeModel, synthesize, userPrompt } from "./analyze/synthesize.js";
import { loadHarness, systemPrompt } from "./harness.js";
import type { EvidenceBundle } from "./index.js";

export type EngineId = "claude-code" | "codex" | "anthropic-api" | "none";

export interface ModelOption {
  id: string;
  label: string;
  efforts?: string[];
}

export interface EngineInfo {
  id: EngineId;
  label: string;
  available: boolean;
  detail: string;
  models?: ModelOption[];
  efforts?: string[];
  defaultModel?: string;
  defaultEffort?: string;
}

const ANTHROPIC_MODELS: ModelOption[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5 (Recommended)" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2 (Max reasoning)" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 (Fast & smart)" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (Fastest)" },
  { id: "claude-opus-5", label: "Claude Opus 5" },
];
const ANTHROPIC_EFFORTS = ["low", "medium", "high", "max"];

const CODEX_MODELS: ModelOption[] = [
  { id: "gpt-6.2-sol", label: "GPT-6.2-Sol (Recommended)" },
  { id: "gpt-6.2-astra", label: "GPT-6.2-Astra" },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
  { id: "gpt-reserve", label: "GPT-Reserve" },
  { id: "gpt-6.1-sol", label: "GPT-6.1-Sol" },
  { id: "gpt-6-astra", label: "GPT-6-Astra" },
  { id: "gpt-6-sol", label: "GPT-6-Sol" },
  { id: "gpt-6-luna", label: "GPT-6-Luna" },
  { id: "gpt-5.6-sol", label: "GPT-5.6-Sol" },
  { id: "gpt-5.6-terra", label: "GPT-5.6-Terra" },
  { id: "gpt-5.6-luna", label: "GPT-5.6-Luna" },
];
const CODEX_EFFORTS = ["low", "medium", "high", "xhigh"];

let anthropicModelsCache: { at: number; models: ModelOption[] } | null = null;

async function fetchAnthropicModels(): Promise<ModelOption[]> {
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) return ANTHROPIC_MODELS;
  if (anthropicModelsCache && Date.now() - anthropicModelsCache.at < 3_600_000) return anthropicModelsCache.models;
  try {
    const client = new Anthropic();
    const page = await Promise.race([
      client.models.list({ limit: 50 }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000)),
    ]);
    const merged = new Map<string, ModelOption>(ANTHROPIC_MODELS.map(m => [m.id, m]));
    for (const m of page.data ?? []) {
      if (!merged.has(m.id)) merged.set(m.id, { id: m.id, label: m.display_name || m.id });
    }
    const list = [...merged.values()];
    anthropicModelsCache = { at: Date.now(), models: list };
    return list;
  } catch {
    return ANTHROPIC_MODELS;
  }
}

function readCodexModels(): ModelOption[] {
  const cachePath = join(codexHome(), "models_cache.json");
  if (!existsSync(cachePath)) return CODEX_MODELS;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as {
      models?: Array<{ slug?: string; display_name?: string; supported_reasoning_levels?: Array<{ effort?: string }> }>;
    };
    const merged = new Map<string, ModelOption>();
    for (const m of parsed.models ?? []) {
      if (!m.slug) continue;
      const efforts = (m.supported_reasoning_levels ?? []).map(x => x.effort).filter((x): x is string => Boolean(x));
      merged.set(m.slug, { id: m.slug, label: m.display_name || m.slug, ...(efforts.length ? { efforts } : {}) });
    }
    for (const m of CODEX_MODELS) if (!merged.has(m.id)) merged.set(m.id, m);
    return [...merged.values()];
  } catch {
    return CODEX_MODELS;
  }
}

function withCustomModel(models: ModelOption[], selected: string | undefined): ModelOption[] {
  if (!selected || models.some(m => m.id === selected)) return models;
  return [{ id: selected, label: `${selected} (configured)` }, ...models];
}

function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

/** Populate $CODEX_HOME/auth.json from CODEX_AUTH_JSON (raw JSON or base64) for headless containers. */
function hydrateCodexAuth(): void {
  const raw = process.env.CODEX_AUTH_JSON?.trim();
  if (!raw) return;
  try {
    const json = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    JSON.parse(json);
    const dir = codexHome();
    const file = join(dir, "auth.json");
    const hashFile = join(dir, ".rem-auth-hash");
    const hash = createHash("sha256").update(json).digest("hex");
    let lastHash = "";
    try {
      lastHash = readFileSync(hashFile, "utf8").trim();
    } catch {
      // nothing recorded yet
    }
    // Codex refreshes its own tokens in place: only write when the file is missing, or
    // when the content we would write differs from the content we wrote last time.
    if (existsSync(file) && lastHash === hash) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, json, { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // ignore on Windows
    }
    writeFileSync(hashFile, hash, { mode: 0o600 });
  } catch {
    // ignore malformed CODEX_AUTH_JSON
  }
}

/** Resolve Windows .cmd npm shims to their underlying .exe or node + .js so multiline prompts don't go through cmd.exe. */
function resolveBin(name: string): { cmd: string; prefixArgs: string[]; shell?: boolean } {
  if (process.platform !== "win32") return { cmd: name, prefixArgs: [] };
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const exe = join(dir, `${name}.exe`);
    if (existsSync(exe)) return { cmd: exe, prefixArgs: [] };
    const cmdFile = join(dir, `${name}.cmd`);
    if (existsSync(cmdFile)) {
      try {
        const body = readFileSync(cmdFile, "utf8");
        const exeMatch = body.match(/%dp0%\\([^"\r\n]+\.exe)/i);
        if (exeMatch?.[1]) {
          const target = join(dirname(cmdFile), exeMatch[1]);
          if (existsSync(target)) return { cmd: target, prefixArgs: [] };
        }
        const jsMatch = body.match(/%dp0%\\([^"\r\n]+\.js)/i);
        if (jsMatch?.[1]) {
          const target = join(dirname(cmdFile), jsMatch[1]);
          if (existsSync(target)) return { cmd: process.execPath, prefixArgs: [target] };
        }
      } catch {
        // fall through
      }
      // A .cmd shim would run the prompt through cmd.exe and mangle it.
      throw new Error(`Cannot run ${name}: only a .cmd shim found at ${cmdFile}; install the native binary or fix PATH`);
    }
  }
  return { cmd: name, prefixArgs: [] };
}

export async function detectEngines(): Promise<EngineInfo[]> {
  hydrateCodexAuth();
  const [claude, codex, anthropicModels] = await Promise.all([version("claude"), version("codex"), fetchAnthropicModels()]);
  const codexModels = readCodexModels();
  const api = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  const oauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ?? "";
  const validOauthToken = Boolean(oauthToken) && /^[\x21-\x7E]+$/.test(oauthToken) && oauthToken.length >= 20;
  const claudeAuthed =
    process.platform === "win32" ||
    validOauthToken ||
    existsSync(join(claudeHome(), ".credentials.json"));
  const codexAuthed = existsSync(join(codexHome(), "auth.json"));

  const claudeDefaultModel = normalizeClaudeModel(process.env.REM_CLAUDE_MODEL || process.env.REM_MODEL || DEFAULT_MODEL);
  const claudeDefaultEffort = process.env.REM_CLAUDE_EFFORT || process.env.REM_EFFORT || DEFAULT_EFFORT;
  const codexDefaultModel = process.env.REM_CODEX_MODEL || codexModels[0]?.id || "gpt-6.2-sol";
  const codexDefaultEffort = process.env.REM_CODEX_EFFORT || "high";
  const apiDefaultModel = normalizeClaudeModel(process.env.REM_ANTHROPIC_MODEL || process.env.REM_MODEL || DEFAULT_MODEL);
  const apiDefaultEffort = process.env.REM_ANTHROPIC_EFFORT || process.env.REM_EFFORT || DEFAULT_EFFORT;

  return [
    {
      id: "claude-code",
      label: "Claude Code (Auth Anthropic)",
      available: Boolean(claude) && claudeAuthed,
      detail: !claude
        ? "not installed (npm i -g @anthropic-ai/claude-code)"
        : claudeAuthed
          ? `${claude} · uses your Claude subscription`
          : oauthToken
            ? `${claude} · invalid CLAUDE_CODE_OAUTH_TOKEN (run claude setup-token)`
            : `${claude} · set CLAUDE_CODE_OAUTH_TOKEN or run claude login`,
      models: withCustomModel(anthropicModels, claudeDefaultModel),
      efforts: ANTHROPIC_EFFORTS,
      defaultModel: claudeDefaultModel,
      defaultEffort: claudeDefaultEffort,
    },
    {
      id: "codex",
      label: "Codex (Auth ChatGPT)",
      available: Boolean(codex) && codexAuthed,
      detail: !codex
        ? "not installed (npm i -g @openai/codex)"
        : codexAuthed
          ? `${codex} · uses your ChatGPT subscription`
          : `${codex} · set CODEX_AUTH_JSON or run codex login`,
      models: withCustomModel(codexModels, codexDefaultModel),
      efforts: CODEX_EFFORTS,
      defaultModel: codexDefaultModel,
      defaultEffort: codexDefaultEffort,
    },
    {
      id: "anthropic-api",
      label: "Anthropic API",
      available: api,
      detail: api ? "ANTHROPIC_API_KEY · billed per token" : "set ANTHROPIC_API_KEY",
      models: withCustomModel(anthropicModels, apiDefaultModel),
      efforts: ANTHROPIC_EFFORTS,
      defaultModel: apiDefaultModel,
      defaultEffort: apiDefaultEffort,
    },
    { id: "none", label: "Evidence only", available: true, detail: "no AI, raw evidence report" },
  ];
}

function version(bin: string): Promise<string | null> {
  return new Promise(resolve => {
    let resolved: { cmd: string; prefixArgs: string[]; shell?: boolean };
    try {
      resolved = resolveBin(bin);
    } catch {
      return resolve(null); // unusable binary (e.g. a .cmd-only shim): treat as unavailable
    }
    const p = spawn(resolved.cmd, [...resolved.prefixArgs, "--version"], { stdio: ["ignore", "pipe", "ignore"], shell: resolved.shell });
    let out = "";
    p.stdout.on("data", d => (out += d));
    p.on("error", () => resolve(null));
    p.on("close", code => resolve(code === 0 ? out.trim().split("\n")[0]!.slice(0, 60) : null));
    setTimeout(() => (p.kill(), resolve(null)), 8000);
  });
}

export interface WriteOptions {
  model?: string;
  effort?: string;
  onText?: (delta: string) => void;
  onStatus?: (msg: string) => void;
  signal?: AbortSignal;
}

const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,80}$/;

const ENGINE_LABELS: Record<EngineId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex (ChatGPT)",
  "anthropic-api": "Anthropic API",
  none: "Evidence only",
};

export function formatEngineError(engine: EngineId, raw: string, stderr = ""): Error {
  const combined = [raw.trim(), stderr.trim()].filter(Boolean).join(" — ").slice(-600);
  const label = ENGINE_LABELS[engine] ?? engine;
  const lower = combined.toLowerCase();
  let formatted: string;
  if (engine === "codex" && lower.includes("workspace routing discovery failed")) {
    formatted = `[${label} Auth] workspace routing discovery failed — refresh CODEX_AUTH_JSON from your working local ~/.codex/auth.json (or re-run codex login), or switch to Claude Code / Anthropic API.`;
  } else if (/quota|insufficient_quota|credit balance|rate[_ ]?limit|too many requests|\b429\b|usage limit/i.test(combined)) {
    formatted = `[${label} Quota / Rate Limit] ${combined}`;
  } else if (/unauthoriz|invalid auth|invalid_api_key|authentication|oauth|token.*expired|non-ascii|\b401\b|\b403\b/i.test(combined)) {
    formatted = `[${label} Auth] ${combined}`;
  } else {
    formatted = `[${label}] ${combined || "unknown engine failure"}`;
  }
  console.error("[rem engine]", formatted);
  return new Error(formatted);
}

export async function writeReport(engine: EngineId, bundle: EvidenceBundle, opts: WriteOptions = {}): Promise<{ markdown: string; model?: string }> {
  // Model and effort names become CLI arguments: never let them look like flags.
  if (opts.model && !VALID_ID.test(opts.model)) throw new Error("Invalid model name");
  if (opts.effort && !VALID_ID.test(opts.effort)) throw new Error("Invalid effort level");
  if (engine === "claude-code") return runClaudePrompt(systemPrompt(loadHarness()), userPrompt(bundle), opts);
  if (engine === "codex") return runCodexPrompt(systemPrompt(loadHarness()), userPrompt(bundle), opts);
  if (engine === "anthropic-api") {
    try {
      const res = await synthesize(bundle, { model: opts.model, effort: opts.effort, onText: opts.onText });
      return { markdown: res.markdown, model: res.model };
    } catch (err) {
      throw formatEngineError("anthropic-api", err instanceof Error ? err.message : String(err));
    }
  }
  throw new Error(`Engine ${engine} does not write reports`);
}

const TRANSLATE_SYSTEM =
  "You are a precise marketing translator. Translate the given Markdown report into natural, professional Arabic. Preserve ALL Markdown structure (headings, tables, lists, blockquotes, links), keep brand names, product names, URLs, code spans, and EVERY evidence citation like [E1], [E12] completely unchanged. Reply with ONLY the translated Arabic Markdown.";

export async function translateReport(
  preferredEngine: EngineId | undefined,
  markdown: string,
  opts: { model?: string; effort?: string; onText?: (delta: string) => void; onStatus?: (msg: string) => void; signal?: AbortSignal } = {},
): Promise<{ markdown: string; engine: EngineId }> {
  if (opts.model && !VALID_ID.test(opts.model)) throw new Error("Invalid model name");
  if (opts.effort && !VALID_ID.test(opts.effort)) throw new Error("Invalid effort level");
  const engines = await detectEngines();
  const pick =
    (preferredEngine && preferredEngine !== "none" && engines.find(e => e.id === preferredEngine && e.available)) ||
    engines.find(e => e.id !== "none" && e.available);
  if (!pick) throw new Error("No AI engine available to translate the report. Enable Anthropic API, Claude Code, or Codex.");

  const usePassed = pick.id === preferredEngine;
  const model = usePassed ? (opts.model ?? pick.defaultModel) : pick.defaultModel;
  const effort = usePassed ? (opts.effort ?? pick.defaultEffort) : pick.defaultEffort;
  const prompt = `Translate this report into Arabic:\n\n${markdown}`;

  if (pick.id === "claude-code") {
    const res = await runClaudePrompt(TRANSLATE_SYSTEM, prompt, { model, effort, onText: opts.onText, onStatus: opts.onStatus, signal: opts.signal });
    return { markdown: res.markdown, engine: "claude-code" };
  }
  if (pick.id === "codex") {
    const res = await runCodexPrompt(TRANSLATE_SYSTEM, prompt, { model, effort, onText: opts.onText, onStatus: opts.onStatus, signal: opts.signal });
    return { markdown: res.markdown, engine: "codex" };
  }
  const client = new Anthropic();
  const apiModel = normalizeClaudeModel(model ?? process.env.REM_ANTHROPIC_MODEL ?? process.env.REM_MODEL ?? DEFAULT_MODEL);
  opts.onStatus?.(`Translating with Anthropic (${apiModel})…`);
  const stream = client.messages.stream({
    model: apiModel,
    max_tokens: 32_000,
    system: TRANSLATE_SYSTEM,
    messages: [{ role: "user", content: prompt }],
  });
  if (opts.onText) stream.on("text", opts.onText);
  const msg = await stream.finalMessage();
  if (msg.stop_reason === "max_tokens") throw new Error("Arabic translation truncated (max_tokens)");
  const translated = msg.content
    .flatMap(b => (b.type === "text" ? [b.text] : []))
    .join("")
    .trim();
  if (!translated) throw new Error("Empty Arabic translation");
  return { markdown: translated, engine: "anthropic-api" };
}

/** A scratch cwd so the CLIs don't pick up a project's CLAUDE.md / AGENTS.md. */
function scratchDir(): string {
  const dir = join(tmpdir(), "reverse-engineer-marketing-engine");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function envWithout(...keys: string[]): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of keys) delete env[k];
  return env;
}

function runClaudePrompt(system: string, prompt: string, opts: WriteOptions = {}): Promise<{ markdown: string; model?: string }> {
  const args = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools", "",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--setting-sources", "project",
    "--system-prompt", system,
  ];
  const rawModel = opts.model ?? process.env.REM_CLAUDE_MODEL ?? process.env.REM_MODEL;
  const model = rawModel ? normalizeClaudeModel(rawModel) : undefined;
  const effort = opts.effort ?? process.env.REM_CLAUDE_EFFORT ?? process.env.REM_EFFORT;
  if (model && VALID_ID.test(model)) args.push("--model", model);
  if (effort && VALID_ID.test(effort)) args.push("--effort", effort);
  return new Promise((resolve, reject) => {
    const resolved = resolveBin("claude");
    const p = spawn(resolved.cmd, [...resolved.prefixArgs, ...args], { cwd: scratchDir(), env: envWithout("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"), signal: opts.signal, shell: resolved.shell });
    let text = "";
    let model: string | undefined;
    let final: string | undefined;
    let error: string | undefined;
    let stderr = "";
    p.stderr.on("data", d => (stderr = (stderr + d).slice(-2000)));
    createInterface({ input: p.stdout }).on("line", line => {
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.type === "system" && m.subtype === "init") {
        model = m.model;
        opts.onStatus?.(`Claude Code (${m.model}${m.apiKeySource && m.apiKeySource !== "none" ? `, ${m.apiKeySource}` : ", subscription"}) is writing…`);
      } else if (m.type === "stream_event" && m.event?.type === "content_block_delta" && m.event.delta?.type === "text_delta") {
        text += m.event.delta.text;
        opts.onText?.(m.event.delta.text);
      } else if (m.type === "result") {
        if (m.is_error) error = String(m.result || m.subtype || "Claude Code failed");
        else final = m.result;
      }
    });
    p.on("error", err => reject(formatEngineError("claude-code", err.message, stderr)));
    p.on("close", code => {
      const markdown = (final ?? text).trim();
      if (error) reject(formatEngineError("claude-code", error, stderr));
      else if (!markdown) reject(formatEngineError("claude-code", `exited ${code} with no output`, stderr));
      else resolve({ markdown, model });
    });
    p.stdin.end(prompt);
  });
}

function runCodexPrompt(system: string, user: string, opts: WriteOptions = {}): Promise<{ markdown: string; model?: string }> {
  const args = ["exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules", "-s", "read-only", "--json"];
  const model = opts.model ?? process.env.REM_CODEX_MODEL;
  const effort = opts.effort ?? process.env.REM_CODEX_EFFORT;
  if (model && VALID_ID.test(model)) args.push("-m", model);
  if (effort && VALID_ID.test(effort)) args.push("-c", `model_reasoning_effort=${effort}`);
  args.push("-");
  const prompt = [
    "<instructions>",
    system,
    "</instructions>",
    "",
    user,
    "",
    "Do not run shell commands or read files: everything you need is above. Reply with only the Markdown report.",
  ].join("\n");
  return new Promise((resolve, reject) => {
    hydrateCodexAuth();
    const resolved = resolveBin("codex");
    const p = spawn(resolved.cmd, [...resolved.prefixArgs, ...args], { cwd: scratchDir(), env: envWithout("OPENAI_API_KEY"), signal: opts.signal, shell: resolved.shell });
    let last = "";
    let failure: string | undefined;
    let stderr = "";
    p.stderr.on("data", d => (stderr = (stderr + d).slice(-2000)));
    opts.onStatus?.("Codex (subscription) is thinking…");
    createInterface({ input: p.stdout }).on("line", line => {
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      const item = m.item;
      if (m.type === "item.completed" && item?.type === "agent_message" && item.text) {
        last = item.text;
        opts.onText?.(item.text);
      } else if ((m.type === "item.started" || m.type === "item.completed") && item?.type === "reasoning") {
        opts.onStatus?.("Codex is reasoning…");
      } else if ((m.type === "item.started" || m.type === "item.completed") && item?.type === "command_execution") {
        opts.onStatus?.(`Codex ran: ${String(item.command ?? "").slice(0, 80)}`);
      } else if (m.type === "turn.failed" || m.type === "error") {
        failure = m.error?.message ?? m.message ?? "Codex failed";
      }
    });
    p.on("error", err => reject(formatEngineError("codex", err.message, stderr)));
    p.on("close", code => {
      if (last.trim()) resolve({ markdown: last.trim() });
      else reject(formatEngineError("codex", failure ?? `exited ${code} with no output`, stderr));
    });
    p.stdin.end(prompt);
  });
}
