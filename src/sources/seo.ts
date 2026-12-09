import type { Ctx } from "../context.js";
import { fetchText } from "../http.js";
import { detectBotWall } from "./html.js";

const AI_BOTS = ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-SearchBot", "PerplexityBot", "Google-Extended", "CCBot", "Applebot-Extended", "Bytespider"];

export interface RobotsFacts {
  sitemaps: string[];
  aiBots: Record<string, "blocked" | "allowed" | "unspecified">;
  disallowCount: number;
}

export function parseRobots(txt: string): RobotsFacts {
  const sitemaps = [...txt.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map(m => m[1]!).slice(0, 20);
  const groups: { agents: string[]; rules: string[] }[] = [];
  let cur: { agents: string[]; rules: string[] } | null = null;
  for (const line of txt.split(/\r?\n/)) {
    const l = line.replace(/#.*/, "").trim();
    const ua = l.match(/^user-agent:\s*(.+)$/i);
    if (ua) {
      if (!cur || cur.rules.length) groups.push((cur = { agents: [], rules: [] }));
      cur.agents.push(ua[1]!.trim().toLowerCase());
      continue;
    }
    const rule = l.match(/^(dis)?allow:\s*(.*)$/i);
    if (rule && cur) cur.rules.push(`${rule[1] ? "D" : "A"}${rule[2]!.trim()}`);
  }
  const aiBots: RobotsFacts["aiBots"] = {};
  for (const bot of AI_BOTS) {
    const g = groups.find(x => x.agents.includes(bot.toLowerCase()));
    aiBots[bot] = !g ? "unspecified" : g.rules.includes("D/") ? "blocked" : "allowed";
  }
  return { sitemaps, aiBots, disallowCount: groups.reduce((n, g) => n + g.rules.filter(r => r.startsWith("D") && r.length > 1).length, 0) };
}

export function parseSitemap(xml: string): { urls: { loc: string; lastmod?: string }[]; children: string[] } {
  const children = /<sitemapindex/i.test(xml) ? [...xml.matchAll(/<sitemap>[\s\S]*?<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map(m => decode(m[1]!)) : [];
  const urls = children.length
    ? []
    : [...xml.matchAll(/<url>([\s\S]*?)<\/url>/gi)].map(m => ({
        loc: decode(m[1]!.match(/<loc>\s*([^<\s]+)\s*<\/loc>/i)?.[1] ?? ""),
        lastmod: m[1]!.match(/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/i)?.[1],
      })).filter(u => u.loc);
  return { urls, children };
}

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

const LOCALE = /^[a-z]{2}(?:-[a-z]{2})?$/i;

export interface SitemapAnalysis {
  totalUrls: number;
  sections: { path: string; count: number; examples: string[]; programmatic: boolean; freshLast90d: number }[];
  locales: string[];
  patterns: Record<"comparison" | "alternatives" | "integrations" | "templates" | "tools" | "glossary" | "useCases" | "locations" | "howTo" | "listicles", number>;
  blogPostsLast30d: number;
  blogPostsLast90d: number;
}

/** Groups URLs by first path segment and spots programmatic-SEO page families. */
export function analyzeSitemap(urls: { loc: string; lastmod?: string }[], now = Date.now()): SitemapAnalysis {
  const sections = new Map<string, { count: number; examples: string[]; slugs: string[]; fresh: number }>();
  const locales = new Set<string>();
  const patterns: SitemapAnalysis["patterns"] = { comparison: 0, alternatives: 0, integrations: 0, templates: 0, tools: 0, glossary: 0, useCases: 0, locations: 0, howTo: 0, listicles: 0 };
  let blog30 = 0;
  let blog90 = 0;
  for (const { loc, lastmod } of urls) {
    let path: string;
    try {
      path = new URL(loc).pathname.toLowerCase();
    } catch {
      continue;
    }
    let segs = path.split("/").filter(Boolean);
    if (segs[0] && LOCALE.test(segs[0]) && segs.length > 1) {
      locales.add(segs[0]);
      segs = segs.slice(1);
    }
    const key = segs.length > 1 ? `/${segs[0]}` : segs.length === 1 ? "/(root pages)" : "/";
    const s = sections.get(key) ?? { count: 0, examples: [], slugs: [], fresh: 0 };
    s.count++;
    if (s.examples.length < 4) s.examples.push(path);
    if (s.slugs.length < 200) s.slugs.push(segs[segs.length - 1] ?? "");
    const ageDays = lastmod ? (now - Date.parse(lastmod)) / 86_400_000 : NaN;
    if (ageDays <= 90) s.fresh++;
    sections.set(key, s);

    if (/-vs-|\/vs\/|\/compare\//.test(path)) patterns.comparison++;
    if (/alternative/.test(path)) patterns.alternatives++;
    if (/\/integrations?\//.test(path)) patterns.integrations++;
    if (/\/templates?\//.test(path)) patterns.templates++;
    if (/\/(tools?|free-tools?|generators?|calculators?)\//.test(path)) patterns.tools++;
    if (/\/(glossary|dictionary|terms|definitions?|what-is)\b/.test(path)) patterns.glossary++;
    if (/\/(use-cases?|for|solutions?|industries)\//.test(path)) patterns.useCases++;
    if (/\/(locations?|cities|near-me|in-[a-z-]+)\b/.test(path)) patterns.locations++;
    if (/how-to-/.test(path)) patterns.howTo++;
    if (/\/(best|top)-|-best-|top-\d+/.test(path)) patterns.listicles++;
    if (/^\/(blog|articles|posts|news|resources|insights|learn|guides?)\b/.test(`/${segs[0] ?? ""}`) && segs.length > 1) {
      if (ageDays <= 30) blog30++;
      if (ageDays <= 90) blog90++;
    }
  }
  const out = [...sections.entries()]
    .map(([path, s]) => ({ path, count: s.count, examples: s.examples, programmatic: isProgrammatic(s.count, s.slugs), freshLast90d: s.fresh }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);
  return { totalUrls: urls.length, sections: out, locales: [...locales].slice(0, 30), patterns, blogPostsLast30d: blog30, blogPostsLast90d: blog90 };
}

/** A big folder whose slugs share a template ("x-vs-y", "best-x-for-y") is programmatic SEO. */
function isProgrammatic(count: number, slugs: string[]): boolean {
  if (count < 40) return false;
  const shapes = new Map<string, number>();
  for (const slug of slugs) {
    const shape = slug.replace(/[a-z0-9]+/g, "w").replace(/(w-)+w/g, m => (m.length > 9 ? "w-…-w" : m));
    shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
  }
  const top = Math.max(...shapes.values());
  return count >= 200 || top / slugs.length > 0.5;
}

/**
 * How a text file answered: readable, genuinely absent, or blocked. "Absent" and
 * "blocked" are different facts — one is a negative observation, the other an Unknown.
 */
type FileRead = { state: "ok" | "absent" | "blocked"; body?: string; detail?: string };

/** Words a WAF block page uses; an HTML page with these is a block, not a missing file. */
const BLOCK_WORDS = /access denied|forbidden|request blocked|blocked by|captcha|robot check|just a moment|verify you are (?:a )?human|are you a robot/i;

async function readTextFile(url: string, timeoutMs = 10_000): Promise<FileRead> {
  try {
    const r = await fetchText(url, { timeoutMs });
    if (r.status === 404 || r.status === 410) return { state: "absent" };
    if (r.status >= 400) return { state: "blocked", detail: `HTTP ${r.status}` };
    const wall = detectBotWall({ status: r.status, body: r.body, contentType: r.contentType });
    if (wall) return { state: "blocked", detail: `bot-check page (${wall})` };
    if (/<html/i.test(r.body.slice(0, 500))) {
      // An HTML page is not a robots.txt — unless it is a block page in disguise.
      return BLOCK_WORDS.test(r.body) ? { state: "blocked", detail: "HTML block page" } : { state: "absent" };
    }
    return { state: "ok", body: r.body };
  } catch (err) {
    return { state: "blocked", detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function collectSeo(ctx: Ctx): Promise<void> {
  const { target, store } = ctx;
  if (!target.url) throw new Error("no website URL");
  const origin = new URL(target.url).origin;

  const [robotsRead, llmsRead] = await Promise.all([readTextFile(`${origin}/robots.txt`), readTextFile(`${origin}/llms.txt`)]);
  const robots = robotsRead.state === "ok" ? parseRobots(robotsRead.body ?? "") : null;
  const llms = llmsRead.state === "ok" ? llmsRead.body ?? "" : "";

  // Sitemaps: robots-declared first, then the usual suspects; follow one index level.
  const seen = new Set<string>();
  const urls: { loc: string; lastmod?: string }[] = [];
  /** Requests that failed in a way that is not "this file does not exist". */
  const problems: string[] = [];
  const read = async (start: string[]) => {
    const queue = [...start];
    while (queue.length && seen.size < 25 && urls.length < 50_000) {
      const sm = queue.shift()!;
      if (seen.has(sm)) continue;
      seen.add(sm);
      try {
        const r = await fetchText(sm, { timeoutMs: 15_000, maxBytes: 20_000_000 });
        if (r.status === 404 || r.status === 410) continue; // no sitemap here — a real negative
        if (r.status >= 400) {
          problems.push(`${sm} → HTTP ${r.status}`);
          continue;
        }
        const wall = detectBotWall({ status: r.status, body: r.body, contentType: r.contentType });
        if (wall) {
          problems.push(`${sm} → bot-check page (${wall})`);
          continue;
        }
        if (!/<(urlset|sitemapindex)/i.test(r.body.slice(0, 2000))) continue; // answered, but not a sitemap
        const parsed = parseSitemap(r.body);
        queue.push(...parsed.children.slice(0, 40));
        urls.push(...parsed.urls);
      } catch (err) {
        problems.push(`${sm} → ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
  if (robotsRead.state === "blocked") problems.push(`robots.txt → ${robotsRead.detail}`);
  await read(robots?.sitemaps ?? []);
  for (const fallback of ["sitemap.xml", "sitemap_index.xml", "sitemap-index.xml"]) {
    if (urls.length) break;
    await read([`${origin}/${fallback}`]);
  }

  const analysis = analyzeSitemap(urls);
  // "No readable sitemap" is only a negative observation when the requests really
  // answered; a 403 / 429 / 5xx / bot wall is an Unknown, not an empty sitemap.
  if (urls.length || !problems.length) {
    store.add({
      source: "seo",
      kind: "derivation",
      title: urls.length ? `Sitemap: ${analysis.totalUrls.toLocaleString("en-US")} URLs, ${analysis.sections.filter(s => s.programmatic).length} programmatic page families, ${analysis.blogPostsLast90d} content updates in 90d` : "No readable sitemap found",
      url: [...seen][0],
      data: { ...analysis, sitemapsRead: [...seen].slice(0, 10) },
    });
  }
  if (problems.length) {
    store.unknown({
      channel: "seo",
      reason: urls.length
        ? `Partial sitemap coverage (${problems.slice(0, 3).join("; ")}) — URL counts are a lower bound`
        : `Sitemap could not be read (${problems.slice(0, 3).join("; ")}) — the server may be blocking us; check by hand`,
      manualCheck: `${origin}/sitemap.xml`,
    });
  }

  const llmsLabel = llmsRead.state === "blocked" ? "llms.txt unreadable" : llms ? "has llms.txt" : "no llms.txt";
  const robotsLabel =
    robotsRead.state === "blocked"
      ? "robots.txt unreadable"
      : robots
        ? Object.entries(robots.aiBots).filter(([, v]) => v === "blocked").map(([k]) => k).join(", ") || "no AI bots blocked"
        : "robots.txt missing";
  store.add({
    source: "seo",
    kind: "observation",
    title: `AI-search stance: ${llmsLabel}; ${robotsLabel}`,
    url: `${origin}/robots.txt`,
    data: { robots, llmsTxt: llms ? llms.slice(0, 1500) : null, robotsReadable: robotsRead.state === "ok", llmsReadable: llmsRead.state === "ok" },
  });
  if (robotsRead.state === "blocked") {
    store.unknown({
      channel: "geo",
      reason: `robots.txt could not be read (${robotsRead.detail}) — AI-crawler stance unknown`,
      manualCheck: `${origin}/robots.txt`,
    });
  }

  if (ctx.sc && target.domain && ctx.sc.can()) {
    // What Google surfaces first for the domain ≈ their SEO money pages.
    const res = await ctx.sc.get<any>("/v1/google/search", { query: `site:${target.domain}` }).catch(() => null);
    const results = (res?.results ?? []).slice(0, 10).map((r: any) => ({ title: r.title, url: r.url, description: r.description }));
    if (results.length) store.add({ source: "seo", kind: "observation", title: `Top Google results for site:${target.domain}`, url: `https://www.google.com/search?q=site:${target.domain}`, data: results });
  }
}
