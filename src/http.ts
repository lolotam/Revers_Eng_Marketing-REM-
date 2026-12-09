import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const UA =
  process.env.REM_USER_AGENT ||
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36";

export interface FetchedPage {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
}

/**
 * REM only reads public websites. Block loopback / private / link-local targets so a
 * hostile robots.txt, sitemap or redirect can't point it at the user's machine or LAN
 * (including REM's own local web server). Hostnames that *resolve* to private IPs are
 * not checked here (no DNS pinning); this blocks literal addresses and localhost names.
 */
export function assertPublicUrl(raw: string): URL {
  const u = new URL(raw);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`Blocked non-http URL: ${u.protocol}`);
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".") && !isIP(host)) throw new Error(`Blocked private host: ${host}`);
  const v = isIP(host);
  if (v === 4) {
    const [a, b] = host.split(".").map(Number) as [number, number];
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224)
      throw new Error(`Blocked private address: ${host}`);
  } else if (v === 6) {
    if (host === "::" || host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith("::ffff:")) throw new Error(`Blocked private address: ${host}`);
  }
  return u;
}

/** fetch() with redirects followed by hand so every hop is checked with assertPublicUrl. */
async function safeFetch(url: string, init: RequestInit & { signal: AbortSignal }): Promise<Response> {
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    assertPublicUrl(current);
    const res = await fetch(current, { ...init, redirect: "manual" });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!loc) {
      Object.defineProperty(res, "url", { value: current });
      return res;
    }
    current = new URL(loc, current).toString();
  }
  throw new Error(`Too many redirects: ${url}`);
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;
const META_MARKER = Buffer.from("\n__REM_META__:", "utf8");

/**
 * One curl request that does NOT follow redirects. Returns the status, the content type,
 * the redirect target and the raw body bytes — the body is decoded once, in one go, so
 * multibyte text (Arabic) survives.
 */
function curlOnce(url: string, sec: number, maxBytes: number): Promise<{ status: number; contentType: string; redirectUrl: string; body: string } | null> {
  return new Promise(resolve => {
    const args = [
      "-sS",
      "--compressed",
      "--proto", "=http,https",
      "--max-time", String(sec),
      "-A", UA,
      "-H", "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "-H", "Accept-Language: en-US,en;q=0.9,ar;q=0.8",
      "-H", "Upgrade-Insecure-Requests: 1",
      "-H", "Sec-Fetch-Dest: document",
      "-H", "Sec-Fetch-Mode: navigate",
      "-H", "Sec-Fetch-Site: none",
      "-w", "\n__REM_META__:%{http_code}\t%{url_effective}\t%{content_type}\t%{redirect_url}",
      url,
    ];
    const chunks: Buffer[] = [];
    let kept = 0;
    let total = 0;
    let tail = Buffer.alloc(0);
    const p = spawn("curl", args, { stdio: ["ignore", "pipe", "ignore"] });
    p.stdout.on("data", (d: Buffer) => {
      total += d.length;
      const room = Math.max(0, maxBytes - kept);
      if (room > 0) {
        const head = d.subarray(0, room);
        chunks.push(head);
        kept += head.length;
      }
      // Keep the tail so the trailing meta line is always found, even for huge bodies.
      tail = Buffer.concat([tail, d]).subarray(-4096);
    });
    p.on("error", () => resolve(null));
    p.on("close", code => {
      if (code !== 0) return resolve(null);
      // Split body from meta on the byte level: the body may be cut short, the meta never is.
      const marker = tail.lastIndexOf(META_MARKER);
      if (marker < 0) return resolve(null);
      const markerAt = total - tail.length + marker;
      const parts = tail.subarray(marker + META_MARKER.length).toString("utf8").trim().split("\t");
      const buf = Buffer.concat(chunks);
      resolve({
        status: Number(parts[0] || 0),
        contentType: parts[2] || "",
        redirectUrl: parts[3] || "",
        body: buf.subarray(0, Math.min(markerAt, buf.length)).toString("utf8"),
      });
    });
  });
}

/** curl fallback that follows redirects by hand, so every hop is checked with assertPublicUrl. */
export async function curlFallback(url: string, timeoutMs: number, maxBytes: number): Promise<FetchedPage | null> {
  const sec = Math.max(5, Math.ceil(timeoutMs / 1000));
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    assertPublicUrl(current);
    const res = await curlOnce(current, sec, maxBytes);
    if (!res) return null;
    if (REDIRECT_STATUSES.has(res.status) && res.redirectUrl) {
      let next: string;
      try {
        next = new URL(res.redirectUrl, current).toString();
      } catch {
        return null;
      }
      current = next;
      continue;
    }
    const body = res.body;
    return {
      url,
      finalUrl: current,
      status: res.status,
      contentType: res.contentType,
      body: body.length > maxBytes ? body.slice(0, maxBytes) : body,
    };
  }
  return null;
}

export async function fetchText(
  url: string,
  opts: { timeoutMs?: number; headers?: Record<string, string>; maxBytes?: number } = {},
): Promise<FetchedPage> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const max = opts.maxBytes ?? 3_000_000;
  try {
    const res = await safeFetch(url, {
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9,ar;q=0.8",
        "upgrade-insecure-requests": "1",
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
        "sec-fetch-site": "none",
        ...opts.headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 403 || res.status === 405 || res.status === 503) {
      const viaCurl = await curlFallback(url, timeoutMs, max);
      if (viaCurl && viaCurl.status > 0 && viaCurl.status < 400) return viaCurl;
    }
    let body = await res.text();
    if (body.length > max) body = body.slice(0, max);
    return { url, finalUrl: res.url || url, status: res.status, contentType: res.headers.get("content-type") ?? "", body };
  } catch (err) {
    const viaCurl = await curlFallback(url, timeoutMs, max).catch(() => null);
    if (viaCurl && viaCurl.status > 0 && viaCurl.status < 400) return viaCurl;
    throw err;
  }
}

export async function fetchJson<T = unknown>(
  url: string,
  opts: { timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: T | null }> {
  const res = await safeFetch(url, {
    headers: { "user-agent": UA, accept: "application/json", ...opts.headers },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
  });
  const json = (await res.json().catch(() => null)) as T | null;
  return { status: res.status, json };
}

// Small disk cache so agents re-calling tools don't re-spend paid API credits.
const CACHE_DIR = process.env.REM_CACHE_DIR || join(homedir(), ".cache", "reverse-engineer-marketing");
const TTL_MS = Number(process.env.REM_CACHE_TTL_HOURS ?? 24) * 3_600_000;

export async function cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (process.env.REM_NO_CACHE) return fn();
  const file = join(CACHE_DIR, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as { at: number; value: T };
    if (Date.now() - raw.at < TTL_MS) return raw.value;
  } catch {
    // miss
  }
  const value = await fn();
  try {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(file, JSON.stringify({ at: Date.now(), value }));
  } catch {
    // cache is best-effort
  }
  return value;
}

export function clip(s: unknown, n = 400): string {
  const t = typeof s === "string" ? s : s == null ? "" : String(s);
  const flat = t.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
}

export function median(xs: number[]): number | null {
  const v = xs.filter(n => Number.isFinite(n)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m]! : Math.round((v[m - 1]! + v[m]!) / 2);
}

/** Posts per week across a set of unix-second timestamps. */
export function perWeek(unixSeconds: number[]): number | null {
  const t = unixSeconds.filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (t.length < 2) return null;
  const spanDays = Math.max(1, (t[t.length - 1]! - t[0]!) / 86_400);
  return Math.round((t.length / spanDays) * 7 * 10) / 10;
}

export function daysAgo(unixSeconds: number): number {
  return Math.round((Date.now() / 1000 - unixSeconds) / 86_400);
}
