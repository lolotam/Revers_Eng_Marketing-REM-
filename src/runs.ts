// Saved runs (evidence bundle + optional report), stored in a local SQLite database
// ($REM_CACHE_DIR/rem.db) with automatic import of legacy JSON/Markdown files in runs/.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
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
      report_engine TEXT,
      report_model TEXT,
      report_at TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runs_domain ON runs(domain);
    CREATE INDEX IF NOT EXISTS idx_runs_updated ON runs(updated_at DESC);
  `);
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
    INSERT OR IGNORE INTO runs (id, brand, domain, generated_at, evidence_count, logo, bundle_json, report_md, report_engine, report_model, report_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

export async function saveRun(bundle: EvidenceBundle): Promise<{ id: string; path: string }> {
  const id = runId(bundle);
  const db = openDb();
  const json = JSON.stringify(bundle, null, 2);
  db.prepare(`
    INSERT INTO runs (id, brand, domain, generated_at, evidence_count, logo, bundle_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      brand = excluded.brand,
      domain = excluded.domain,
      generated_at = excluded.generated_at,
      evidence_count = excluded.evidence_count,
      logo = excluded.logo,
      bundle_json = excluded.bundle_json,
      updated_at = excluded.updated_at
  `).run(
    id,
    bundle.brand,
    bundle.target.domain ?? null,
    bundle.generatedAt,
    bundle.evidence.length,
    bundle.identity?.logo ?? null,
    json,
    Date.now(),
  );
  return { id, path: DB_PATH };
}

export async function saveReport(id: string, markdown: string, meta: { engine: string; model?: string }): Promise<void> {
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
        INSERT INTO runs (id, brand, domain, generated_at, evidence_count, logo, bundle_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(cleanId, b.brand, b.target?.domain ?? null, b.generatedAt, b.evidence?.length ?? 0, b.identity?.logo ?? null, raw, Date.now());
    }
  }
  db.prepare(`
    UPDATE runs
    SET report_md = ?, report_engine = ?, report_model = ?, report_at = ?, updated_at = ?
    WHERE id = ?
  `).run(markdown, meta.engine, meta.model ?? null, at, Date.now(), cleanId);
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

export async function loadReport(id: string): Promise<{ markdown: string; engine?: string; model?: string } | null> {
  const cleanId = safe(id);
  const db = openDb();
  const row = db.prepare("SELECT report_md, report_engine, report_model FROM runs WHERE id = ?").get(cleanId) as
    | { report_md: string | null; report_engine: string | null; report_model: string | null }
    | undefined;
  if (row?.report_md != null) {
    return {
      markdown: row.report_md,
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
  at: string;
  evidence: number;
  hasReport: boolean;
  logo?: string;
}

export async function listRuns(limit = 50): Promise<RunSummary[]> {
  const db = openDb();
  const rows = db
    .prepare(
      `SELECT id, brand, domain, generated_at, evidence_count, report_md IS NOT NULL AS has_report, logo
       FROM runs
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(limit) as Array<{
    id: string;
    brand: string;
    domain: string | null;
    generated_at: string;
    evidence_count: number;
    has_report: number;
    logo: string | null;
  }>;
  return rows.map(r => ({
    id: r.id,
    brand: r.brand,
    ...(r.domain ? { domain: r.domain } : {}),
    at: r.generated_at,
    evidence: r.evidence_count,
    hasReport: Boolean(r.has_report),
    ...(r.logo ? { logo: r.logo } : {}),
  }));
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
