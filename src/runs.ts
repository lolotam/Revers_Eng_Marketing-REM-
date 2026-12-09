// Saved runs (evidence bundle + optional report), stored in a local SQLite database
// ($REM_CACHE_DIR/rem.db) with automatic import of legacy JSON/Markdown files in runs/.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EvidenceBundle } from "./index.js";

export const DATA_DIR = process.env.REM_CACHE_DIR || join(homedir(), ".cache", "reverse-engineer-marketing");
export const RUNS_DIR = join(DATA_DIR, "runs");
export const DB_PATH = join(DATA_DIR, "rem.db");

const safe = (id: string) => id.replace(/[^a-z0-9._-]/gi, "");

let cachedDb: { path: string; db: DatabaseSync } | null = null;

function ensureColumns(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>).map(c => c.name),
  );
  const additions: [string, string][] = [
    ["status", "TEXT NOT NULL DEFAULT 'done'"],
    ["failed_stage", "TEXT"],
    ["error_message", "TEXT"],
    ["last_engine", "TEXT"],
    ["last_model", "TEXT"],
    ["last_effort", "TEXT"],
    ["report_md_ar", "TEXT"],
    ["gtm_ids", "TEXT"],
  ];
  for (const [col, def] of additions) {
    if (!cols.has(col)) db.exec(`ALTER TABLE runs ADD COLUMN ${col} ${def};`);
  }
}

function openDb(): DatabaseSync {
  if (cachedDb && cachedDb.path === DB_PATH) return cachedDb.db;
  mkdirSync(DATA_DIR, { recursive: true });
  const isNew = !existsSync(DB_PATH);
  const db = new DatabaseSync(DB_PATH);
  if (isNew) {
    try {
      chmodSync(DB_PATH, 0o600);
    } catch {
      // ignore on platforms without POSIX modes
    }
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      brand TEXT NOT NULL,
      domain TEXT,
      generated_at TEXT NOT NULL,
      evidence_count INTEGER NOT NULL,
      logo TEXT,
      bundle_json TEXT NOT NULL,
      report_md TEXT,
      report_md_ar TEXT,
      report_engine TEXT,
      report_model TEXT,
      report_at TEXT,
      status TEXT NOT NULL DEFAULT 'done',
      failed_stage TEXT,
      error_message TEXT,
      last_engine TEXT,
      last_model TEXT,
      last_effort TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runs_domain ON runs(domain);
    CREATE INDEX IF NOT EXISTS idx_runs_updated ON runs(updated_at DESC);
  `);
  ensureColumns(db);
  // Any run still marked 'running' from an earlier server crash/restart becomes resumable as 'failed'.
  db.prepare(
    `UPDATE runs
     SET status = 'failed',
         failed_stage = COALESCE(failed_stage, 'collect'),
         error_message = COALESCE(error_message, 'Interrupted before finishing')
     WHERE status = 'running'`,
  ).run();
  migrateLegacyFiles(db);
  cachedDb = { path: DB_PATH, db };
  return db;
}

function migrateLegacyFiles(db: DatabaseSync): void {
  if (!existsSync(RUNS_DIR)) return;
  let files: string[];
  try {
    files = readdirSync(RUNS_DIR).filter(f => f.endsWith(".json") && !f.endsWith(".meta.json"));
  } catch {
    return;
  }
  const hasRow = db.prepare("SELECT 1 FROM runs WHERE id = ?");
  const insert = db.prepare(`
    INSERT OR IGNORE INTO runs (id, brand, domain, generated_at, evidence_count, logo, bundle_json, report_md, report_engine, report_model, report_at, status, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', ?)
  `);
  for (const f of files) {
    const id = f.slice(0, -5);
    if (hasRow.get(id)) continue;
    try {
      const fullPath = join(RUNS_DIR, f);
      const raw = readFileSync(fullPath, "utf8");
      const b = JSON.parse(raw) as EvidenceBundle;
      const mdPath = join(RUNS_DIR, `${id}.md`);
      const metaPath = join(RUNS_DIR, `${id}.meta.json`);
      const reportMd = existsSync(mdPath) ? readFileSync(mdPath, "utf8") : null;
      const meta = existsSync(metaPath) ? (JSON.parse(readFileSync(metaPath, "utf8")) as { engine?: string; model?: string; at?: string }) : {};
      const mtime = Math.round(statSync(fullPath).mtimeMs);
      insert.run(
        id,
        b.brand,
        b.target?.domain ?? null,
        b.generatedAt,
        b.evidence?.length ?? 0,
        b.identity?.logo ?? null,
        raw,
        reportMd,
        meta.engine ?? null,
        meta.model ?? null,
        meta.at ?? null,
        mtime,
      );
    } catch {
      // skip unreadable legacy file
    }
  }
}

export function runId(bundle: EvidenceBundle): string {
  return `${(bundle.target.domain ?? bundle.brand).replace(/[^a-z0-9.-]/gi, "_")}-${bundle.generatedAt.replace(/[-:T]/g, "").slice(0, 12)}`;
}

export interface SaveRunMeta {
  id?: string;
  status?: "running" | "done" | "failed";
  failedStage?: "collect" | "write" | null;
  errorMessage?: string | null;
  engine?: string;
  model?: string;
  effort?: string;
  /** GTM container ids the user supplied for this run (kept so a retry reuses them). */
  gtmIds?: string[];
}

export async function saveRun(bundle: EvidenceBundle, meta: SaveRunMeta = {}): Promise<{ id: string; path: string }> {
  const id = safe(meta.id || runId(bundle));
  const db = openDb();
  const json = JSON.stringify(bundle, null, 2);
  const status = meta.status ?? "done";
  db.prepare(`
    INSERT INTO runs (id, brand, domain, generated_at, evidence_count, logo, bundle_json, status, failed_stage, error_message, last_engine, last_model, last_effort, gtm_ids, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      brand = excluded.brand,
      domain = excluded.domain,
      generated_at = excluded.generated_at,
      evidence_count = excluded.evidence_count,
      logo = excluded.logo,
      bundle_json = excluded.bundle_json,
      status = excluded.status,
      failed_stage = excluded.failed_stage,
      error_message = excluded.error_message,
      last_engine = COALESCE(excluded.last_engine, runs.last_engine),
      last_model = COALESCE(excluded.last_model, runs.last_model),
      last_effort = COALESCE(excluded.last_effort, runs.last_effort),
      gtm_ids = COALESCE(excluded.gtm_ids, runs.gtm_ids),
      updated_at = excluded.updated_at
  `).run(
    id,
    bundle.brand,
    bundle.target.domain ?? null,
    bundle.generatedAt,
    bundle.evidence.length,
    bundle.identity?.logo ?? null,
    json,
    status,
    meta.failedStage ?? null,
    meta.errorMessage ?? null,
    meta.engine ?? null,
    meta.model ?? null,
    meta.effort ?? null,
    meta.gtmIds?.length ? JSON.stringify(meta.gtmIds) : null,
    Date.now(),
  );
  return { id, path: DB_PATH };
}

export async function markRunFailed(
  id: string,
  stage: "collect" | "write",
  errorMessage: string,
  opts: { engine?: string; model?: string; effort?: string } = {},
): Promise<void> {
  const cleanId = safe(id);
  const db = openDb();
  db.prepare(`
    UPDATE runs
    SET status = 'failed',
        failed_stage = ?,
        error_message = ?,
        last_engine = COALESCE(?, last_engine),
        last_model = COALESCE(?, last_model),
        last_effort = COALESCE(?, last_effort),
        updated_at = ?
    WHERE id = ?
  `).run(stage, errorMessage, opts.engine ?? null, opts.model ?? null, opts.effort ?? null, Date.now(), cleanId);
}

export async function markRunDone(id: string, meta: { engine?: string; model?: string; effort?: string } = {}): Promise<void> {
  const cleanId = safe(id);
  const db = openDb();
  db.prepare(`
    UPDATE runs
    SET status = 'done',
        failed_stage = NULL,
        error_message = NULL,
        last_engine = COALESCE(?, last_engine),
        last_model = COALESCE(?, last_model),
        last_effort = COALESCE(?, last_effort),
        updated_at = ?
    WHERE id = ?
  `).run(meta.engine ?? null, meta.model ?? null, meta.effort ?? null, Date.now(), cleanId);
}

export async function saveReport(
  id: string,
  markdown: string,
  meta: { engine: string; model?: string; effort?: string; keepRunning?: boolean },
): Promise<void> {
  const cleanId = safe(id);
  const db = openDb();
  const at = new Date().toISOString();
  const existing = db.prepare("SELECT 1 FROM runs WHERE id = ?").get(cleanId);
  if (!existing) {
    // Support flows like `rem demo` that place a JSON file in RUNS_DIR right before calling saveReport().
    const legacyJson = join(RUNS_DIR, `${cleanId}.json`);
    if (existsSync(legacyJson)) {
      const raw = await readFile(legacyJson, "utf8");
      const b = JSON.parse(raw) as EvidenceBundle;
      db.prepare(`
        INSERT INTO runs (id, brand, domain, generated_at, evidence_count, logo, bundle_json, status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'done', ?)
      `).run(cleanId, b.brand, b.target?.domain ?? null, b.generatedAt, b.evidence?.length ?? 0, b.identity?.logo ?? null, raw, Date.now());
    }
  }
  db.prepare(`
    UPDATE runs
    SET report_md = ?,
        report_engine = ?,
        report_model = ?,
        report_at = ?,
        status = ?,
        failed_stage = NULL,
        error_message = NULL,
        last_engine = ?,
        last_model = COALESCE(?, last_model),
        last_effort = COALESCE(?, last_effort),
        updated_at = ?
    WHERE id = ?
  `).run(
    markdown,
    meta.engine,
    meta.model ?? null,
    at,
    meta.keepRunning ? "running" : "done",
    meta.engine,
    meta.model ?? null,
    meta.effort ?? null,
    Date.now(),
    cleanId,
  );
}

export async function saveReportAr(id: string, markdownAr: string): Promise<void> {
  const cleanId = safe(id);
  const db = openDb();
  db.prepare(`UPDATE runs SET report_md_ar = ?, updated_at = ? WHERE id = ?`).run(markdownAr, Date.now(), cleanId);
}

export async function loadRun(id: string): Promise<EvidenceBundle> {
  const cleanId = safe(id);
  const db = openDb();
  const row = db.prepare("SELECT bundle_json FROM runs WHERE id = ?").get(cleanId) as { bundle_json: string } | undefined;
  if (row) return JSON.parse(row.bundle_json) as EvidenceBundle;
  try {
    return JSON.parse(await readFile(join(RUNS_DIR, `${cleanId}.json`), "utf8")) as EvidenceBundle;
  } catch {
    throw new Error(`Unknown run "${id}"`);
  }
}

export interface RunMeta {
  status: "running" | "done" | "failed";
  failedStage?: string;
  errorMessage?: string;
  lastEngine?: string;
  lastModel?: string;
  lastEffort?: string;
  gtmIds?: string[];
}

export async function loadRunMeta(id: string): Promise<RunMeta> {
  const cleanId = safe(id);
  const db = openDb();
  const row = db
    .prepare("SELECT status, failed_stage, error_message, last_engine, last_model, last_effort, gtm_ids FROM runs WHERE id = ?")
    .get(cleanId) as
    | {
        status: string | null;
        failed_stage: string | null;
        error_message: string | null;
        last_engine: string | null;
        last_model: string | null;
        last_effort: string | null;
        gtm_ids: string | null;
      }
    | undefined;
  if (!row) return { status: "done" };
  return {
    status: (row.status as RunMeta["status"]) || "done",
    ...(row.failed_stage ? { failedStage: row.failed_stage } : {}),
    ...(row.error_message ? { errorMessage: row.error_message } : {}),
    ...(row.last_engine ? { lastEngine: row.last_engine } : {}),
    ...(row.last_model ? { lastModel: row.last_model } : {}),
    ...(row.last_effort ? { lastEffort: row.last_effort } : {}),
    ...(row.gtm_ids ? { gtmIds: parseGtmIds(row.gtm_ids) } : {}),
  };
}

function parseGtmIds(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function loadReport(id: string): Promise<{ markdown: string; markdownAr?: string; engine?: string; model?: string } | null> {
  const cleanId = safe(id);
  const db = openDb();
  const row = db.prepare("SELECT report_md, report_md_ar, report_engine, report_model FROM runs WHERE id = ?").get(cleanId) as
    | { report_md: string | null; report_md_ar: string | null; report_engine: string | null; report_model: string | null }
    | undefined;
  if (row?.report_md != null) {
    return {
      markdown: row.report_md,
      ...(row.report_md_ar ? { markdownAr: row.report_md_ar } : {}),
      ...(row.report_engine ? { engine: row.report_engine } : {}),
      ...(row.report_model ? { model: row.report_model } : {}),
    };
  }
  try {
    const markdown = await readFile(join(RUNS_DIR, `${cleanId}.md`), "utf8");
    const meta = JSON.parse(await readFile(join(RUNS_DIR, `${cleanId}.meta.json`), "utf8").catch(() => "{}"));
    return { markdown, ...meta };
  } catch {
    return null;
  }
}

export interface RunSummary {
  id: string;
  brand: string;
  domain?: string;
  target?: string;
  at: string;
  evidence: number;
  hasReport: boolean;
  hasAr: boolean;
  status: "running" | "done" | "failed";
  failedStage?: string;
  errorMessage?: string;
  lastEngine?: string;
  lastModel?: string;
  lastEffort?: string;
  logo?: string;
}

export async function listRuns(limit = 50): Promise<RunSummary[]> {
  const db = openDb();
  const rows = db
    .prepare(
      `SELECT id, brand, domain, json_extract(bundle_json, '$.target.input') AS target_input,
              generated_at, evidence_count, report_md IS NOT NULL AS has_report, report_md_ar IS NOT NULL AS has_ar,
              status, failed_stage, error_message, last_engine, last_model, last_effort, logo
       FROM runs
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(limit) as Array<{
    id: string;
    brand: string;
    domain: string | null;
    target_input: string | null;
    generated_at: string;
    evidence_count: number;
    has_report: number;
    has_ar: number;
    status: string | null;
    failed_stage: string | null;
    error_message: string | null;
    last_engine: string | null;
    last_model: string | null;
    last_effort: string | null;
    logo: string | null;
  }>;
  return rows.map(r => ({
    id: r.id,
    brand: r.brand,
    ...(r.domain ? { domain: r.domain } : {}),
    ...(r.target_input ? { target: r.target_input } : {}),
    at: r.generated_at,
    evidence: r.evidence_count,
    hasReport: Boolean(r.has_report),
    hasAr: Boolean(r.has_ar),
    status: (r.status as RunSummary["status"]) || "done",
    ...(r.failed_stage ? { failedStage: r.failed_stage } : {}),
    ...(r.error_message ? { errorMessage: r.error_message } : {}),
    ...(r.last_engine ? { lastEngine: r.last_engine } : {}),
    ...(r.last_model ? { lastModel: r.last_model } : {}),
    ...(r.last_effort ? { lastEffort: r.last_effort } : {}),
    ...(r.logo ? { logo: r.logo } : {}),
  }));
}

export async function deleteRun(id: string): Promise<boolean> {
  const cleanId = safe(id);
  const db = openDb();
  const info = db.prepare("DELETE FROM runs WHERE id = ?").run(cleanId);
  for (const ext of [".json", ".md", ".meta.json"]) {
    const p = join(RUNS_DIR, `${cleanId}${ext}`);
    if (existsSync(p)) {
      try {
        unlinkSync(p);
      } catch {
        // ignore
      }
    }
  }
  return Number(info.changes ?? 0) > 0;
}

/** Saved runs for a domain, newest first (for `rem diff <domain>`). */
export async function runsForDomain(domain: string): Promise<RunSummary[]> {
  const d = domain.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase();
  return (await listRuns(500)).filter(r => (r.domain ?? "").toLowerCase() === d).sort((a, b) => b.at.localeCompare(a.at));
}

/** A run id, a path to an evidence bundle JSON, or a domain (latest run). */
export async function resolveRun(ref: string): Promise<EvidenceBundle> {
  if (/\.json$/i.test(ref)) return JSON.parse(await readFile(ref, "utf8")) as EvidenceBundle;
  try {
    return await loadRun(ref);
  } catch {
    const latest = (await runsForDomain(ref))[0];
    if (!latest) throw new Error(`No saved run for "${ref}". Run \`rem ${ref}\` first.`);
    return loadRun(latest.id);
  }
}
