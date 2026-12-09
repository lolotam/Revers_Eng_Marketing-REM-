// Reddit marketing: is the company (or its founders) working Reddit on purpose?
// Signals: brand/founder accounts posting or replying, launch/"I built" posts,
// an owned subreddit, comparison threads they show up in, and Reddit threads
// that rank on Google for the brand (the Reddit-SEO surface).
import { addContent, type Ctx } from "../context.js";
import { clip } from "../http.js";

/**
 * One API call and how it went. Reddit blocks datacentre IPs hard, and a blocked
 * call that is read as "no results" is the worst possible lie: it turns a block
 * into "0 threads naming the brand".
 */
interface Attempt<T> {
  ok: boolean;
  data: T | null;
  status?: number;
  error?: string;
}

async function attempt<T>(fn: () => Promise<T | null>): Promise<Attempt<T>> {
  try {
    const data = await fn();
    if (data == null) return { ok: false, data: null, error: "empty or non-JSON response" };
    return { ok: true, data };
  } catch (err) {
    const status = typeof (err as { status?: unknown } | null)?.status === "number" ? (err as { status: number }).status : undefined;
    return { ok: false, data: null, status, error: err instanceof Error ? err.message : String(err) };
  }
}

/** A response only counts when it carries the array we expect to count. */
const hasPosts = (d: any): boolean => Array.isArray(d?.posts);
const hasResults = (d: any): boolean => Array.isArray(d?.results);
const hasComments = (d: any): boolean => Array.isArray(d?.comments);

const SELF_PROMO = /\b(?:i|we) (?:just )?(?:built|made|created|launched|developed|shipped)\b|\bmy (?:app|startup|tool|side ?project|product|saas)\b|\bfeedback on my\b|\bshow ?off\b/i;
const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const brandRe = (brand: string) => brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "[\\s-]?");

/**
 * Brand/founder-affiliated = username contains the brand or a founder's surname,
 * or the text ties the author to *this* brand ("I built Cal AI", "founder of Linear",
 * "Notion team here", "disclosure: … Cal AI"). Generic "I made…" is not enough.
 */
export function affiliated(text: string, author: string, brand: string, founderKeys: string[] = []): boolean {
  const a = norm(author);
  if (norm(brand).length >= 4 && a.includes(norm(brand))) return true;
  if (founderKeys.some(k => k.length >= 5 && a.includes(k))) return true;
  const b = brandRe(brand);
  return [
    new RegExp(`\\b(?:i|we)(?: just| finally| recently)? (?:built|made|created|launched|developed|shipped|run|started|founded) ${b}\\b`, "i"),
    new RegExp(`\\b(?:co-?founder|founder|ceo|dev|developer|maker|creator|team) (?:of|at|behind|from) ${b}\\b`, "i"),
    new RegExp(`\\b${b} (?:co-?founder|founder|dev|team|ceo) here\\b`, "i"),
    new RegExp(`\\b(?:disclaimer|disclosure|full transparency)\\b[^.]{0,100}\\b${b}\\b|\\b${b}\\b[^.]{0,100}\\b(?:disclaimer|disclosure)\\b`, "i"),
  ].some(re => re.test(text));
}
const COMPARISON = /\bvs\.?\b|\bversus\b|alternative|better than|switch(?:ed|ing)? (?:from|to)|compared? to|instead of/i;
const ASK = /recommend|suggestions?|best .{0,30}(?:app|tool|software)|looking for|which .{0,20}should|anyone (?:use|tried)/i;

export interface RedditPost {
  id: string;
  subreddit: string;
  title: string;
  author: string;
  score: number;
  comments: number;
  date?: string;
  url: string;
  selfPromo: boolean;
  affiliated: boolean;
  comparison: boolean;
}

/** Word-boundary brand match so "Cal AI" doesn't match "local airport". */
export function mentions(text: string, brand: string, domain?: string): boolean {
  const t = text.toLowerCase();
  if (domain && t.includes(domain.toLowerCase())) return true;
  return new RegExp(`(^|[^a-z0-9])${brandRe(brand.toLowerCase())}([^a-z0-9]|$)`).test(t);
}

export function classifyPost(p: any, brand: string, domain?: string, founderKeys: string[] = []): RedditPost | null {
  const text = `${p.title ?? ""}\n${p.selftext ?? ""}`;
  if (!mentions(text, brand, domain)) return null;
  const selfPromo = SELF_PROMO.test(text);
  return {
    id: p.id,
    subreddit: p.subreddit,
    title: clip(p.title, 180),
    author: p.author,
    score: p.score ?? 0,
    comments: p.num_comments ?? 0,
    date: p.created_at_iso?.slice(0, 10),
    url: p.url?.startsWith("http") ? p.url : `https://www.reddit.com${p.permalink}`,
    selfPromo,
    affiliated: affiliated(text, p.author, brand, founderKeys),
    comparison: COMPARISON.test(p.title ?? ""),
  };
}

function walkComments(list: any[], visit: (c: any) => void, depth = 0): void {
  if (!Array.isArray(list) || depth > 6) return;
  for (const c of list) {
    if (!c || typeof c !== "object") continue;
    visit(c);
    const r = c.replies;
    walkComments(Array.isArray(r) ? r : r?.items ?? r?.comments ?? r?.data?.children ?? [], visit, depth + 1);
  }
}

export async function collectReddit(ctx: Ctx): Promise<void> {
  const { store, found, target } = ctx;
  const brand = found.brandName ?? target.brand ?? target.domain ?? "";
  const domain = target.domain;
  const q = encodeURIComponent(brand);
  if (!ctx.sc) {
    store.unknown({ channel: "reddit_marketing", reason: "SCRAPECREATORS_API_KEY not set — Reddit not checked", manualCheck: `https://www.reddit.com/search/?q=${q}` });
    return;
  }
  const sc = ctx.sc;
  const ownGuess = found.socials.reddit ?? brand.replace(/[^A-Za-z0-9_]/g, "");
  const founderKeys = found.founderHints.map(h => norm(h.name.split(/\s+/).pop())).filter(k => k.length >= 5);
  const label = domain?.split(".")[0];
  const [byBrand, byDomain, top, google, sub] = await Promise.all([
    attempt(() => sc.get<any>("/v1/reddit/search", { query: `"${brand}"` })),
    domain ? attempt(() => sc.get<any>("/v1/reddit/search", { query: label && norm(label) !== norm(brand) ? `${domain} OR ${label}` : domain })) : Promise.resolve<Attempt<any> | null>(null),
    sc.can(6) ? attempt(() => sc.get<any>("/v1/reddit/search", { query: `"${brand}"`, sort: "top", timeframe: "year" })) : Promise.resolve<Attempt<any> | null>(null),
    sc.can(6) ? attempt(() => sc.get<any>("/v1/google/search", { query: `site:reddit.com "${brand}"` })) : Promise.resolve<Attempt<any> | null>(null),
    ownGuess.length >= 3 && sc.can(6) ? attempt(() => sc.get<any>("/v1/reddit/subreddit/details", { subreddit: ownGuess })) : Promise.resolve<Attempt<any> | null>(null),
  ]);

  // Every search that did not answer cleanly is a failure, not a zero.
  const failures: { label: string; detail: string }[] = [];
  const check = (label: string, res: Attempt<any> | null, valid: (d: any) => boolean) => {
    if (!res) return; // optional call that was never attempted
    if (!res.ok) {
      failures.push({ label, detail: res.status ? `HTTP ${res.status}` : res.error ?? "request failed" });
      return;
    }
    if (!valid(res.data)) failures.push({ label, detail: "empty or non-JSON response" });
  };
  check("brand search", byBrand, hasPosts);
  check("domain search", byDomain, hasPosts);
  check("top-posts search", top, hasPosts);
  check("Google site:reddit.com search", google, hasResults);

  const seen = new Set<string>();
  const posts: RedditPost[] = [];
  for (const p of [...(byBrand?.data?.posts ?? []), ...(byDomain?.data?.posts ?? []), ...(top?.data?.posts ?? [])] as any[]) {
    if (!p?.id || seen.has(p.id)) continue;
    seen.add(p.id);
    const c = classifyPost(p, brand, domain, founderKeys);
    if (c) posts.push(c);
  }

  // Comments on the biggest threads: who mentions the brand, and is it the brand itself?
  const brandComments: { author: string; score: number; body: string; affiliated: boolean; thread: string; url?: string; date?: string }[] = [];
  const deep = [...posts].sort((a, b) => b.comments - a.comments).slice(0, 3);
  await Promise.all(
    deep.map(async t => {
      if (!sc.can(3)) return;
      const res = await attempt(() => sc.get<any>("/v1/reddit/post/comments", { url: t.url }));
      if (!res.ok || !hasComments(res.data)) {
        failures.push({
          label: `comments on "${clip(t.title, 40)}"`,
          detail: res.ok ? "empty or non-JSON response" : res.status ? `HTTP ${res.status}` : res.error ?? "request failed",
        });
        return;
      }
      walkComments(res.data.comments, c => {
        const body = String(c.body ?? "");
        if (!mentions(body, brand, domain)) return;
        brandComments.push({ author: c.author, score: c.score ?? 0, body: clip(body, 280), affiliated: affiliated(body, c.author, brand, founderKeys), thread: t.title, url: c.url, date: c.created_at_iso?.slice(0, 10) });
      });
    }),
  );

  const subs: Record<string, number> = {};
  for (const p of posts) subs[p.subreddit] = (subs[p.subreddit] ?? 0) + 1;
  const affiliatedPosts = posts.filter(p => p.affiliated);
  const affiliatedComments = brandComments.filter(c => c.affiliated);
  const recommendations = brandComments.filter(c => !c.affiliated).sort((a, b) => b.score - a.score);

  const brandNorm = norm(brand);
  const ownSub =
    sub?.ok && sub.data?.display_name
      ? {
          name: sub.data.display_name as string,
          weeklyActive: sub.data.weekly_active_users ?? null,
          weeklyContributions: sub.data.weekly_contributions ?? null,
          created: String(sub.data.created_at ?? "").slice(0, 10),
          description: clip(sub.data.description, 200),
          linkedFromSite: Boolean(found.socials.reddit),
          note: found.socials.reddit ? "linked from the company site" : String(sub.data.description ?? "").toLowerCase().replace(/[^a-z0-9]/g, "").includes(brandNorm) ? "brand-named subreddit (may be fan-run)" : "same name as the brand — may be unrelated",
        }
      : null;

  const ranking = ((google?.data?.results ?? []) as any[])
    .filter(r => /reddit\.com\/r\//.test(r.url))
    .slice(0, 8)
    .map(r => ({ title: clip(r.title, 140), subreddit: String(r.url).match(/\/r\/([^/]+)/)?.[1], url: r.url, snippet: clip(r.description, 180) }));

  // A blocked Reddit is an Unknown, never a zero. Zero-count observations are only
  // honest when every search actually answered with a usable response.
  const blocked = failures.length > 0;
  if (blocked) {
    const detail = [...new Set(failures.map(f => f.detail))].slice(0, 2).join(", ");
    const reason = `Reddit blocked or rate-limited the server (${detail}) — check by hand`;
    store.unknown({ channel: "reddit_marketing", reason, manualCheck: `https://www.reddit.com/search/?q=${q}` });
    store.unknown({ channel: "community", reason, manualCheck: `https://www.reddit.com/search/?q=${q}` });
  }
  const partialNote = blocked ? `Partial sample — ${failures.map(f => `${f.label} (${f.detail})`).slice(0, 4).join("; ")}; counts are a lower bound` : "";

  const re1 =
    !blocked || affiliatedPosts.length > 0 || affiliatedComments.length > 0
      ? store.add({
          source: "reddit",
          kind: "derivation",
          title: `Reddit marketing: ${affiliatedPosts.length} brand/founder posts, ${affiliatedComments.length} brand/founder replies in big threads${ownSub ? `, r/${ownSub.name} (${ownSub.weeklyActive?.toLocaleString?.("en-US") ?? "?"} weekly active, ${ownSub.note})` : ""}`,
          url: `https://www.reddit.com/search/?q=${q}`,
          data: {
            affiliatedPosts: affiliatedPosts.slice(0, 8),
            affiliatedComments: affiliatedComments.slice(0, 8),
            launchPosts: posts.filter(p => p.selfPromo).slice(0, 6),
            ownSubreddit: ownSub,
            note: [partialNote, "Affiliation is inferred from usernames and phrases like \"I'm the founder\" / \"we built\" — verify before citing as fact."].filter(Boolean).join(" "),
          },
        })
      : null;
  const re2 =
    !blocked || posts.length > 0
      ? store.add({
          source: "reddit",
          kind: "observation",
          title: `Reddit mentions: ${posts.length} threads naming ${brand} across ${Object.keys(subs).length} subreddits, ${posts.filter(p => p.comparison).length} comparison threads, ${recommendations.length} organic mentions in comments`,
          url: `https://www.reddit.com/search/?q=${q}`,
          data: {
            subreddits: Object.fromEntries(Object.entries(subs).sort((a, b) => b[1] - a[1]).slice(0, 12)),
            topThreads: [...posts].sort((a, b) => b.score - a.score).slice(0, 8),
            comparisonThreads: posts.filter(p => p.comparison).slice(0, 6),
            askThreads: posts.filter(p => ASK.test(p.title)).slice(0, 6),
            organicMentions: recommendations.slice(0, 8),
            ...(partialNote ? { note: partialNote } : {}),
          },
        })
      : null;
  if (re1) {
    addContent(ctx, posts.filter(p => p.affiliated).map(p => threadItem(p, ["brand/founder post"])), re1.id);
    addContent(ctx, affiliatedComments.map((c, i) => ({ id: `rc:${c.url ?? i}`, platform: "reddit" as const, kind: "comment" as const, url: c.url ?? "", text: c.body, author: `u/${c.author}`, date: c.date, metrics: { score: c.score }, tags: ["brand/founder reply"], title: `in: ${c.thread}` })), re1.id);
  }
  if (re2) {
    addContent(ctx, [...posts].sort((a, b) => b.score - a.score).map(p => threadItem(p, [p.comparison ? "comparison" : "", ASK.test(p.title) ? "asks for recommendations" : ""].filter(Boolean))), re2.id);
    addContent(ctx, recommendations.slice(0, 10).map((c, i) => ({ id: `rc:${c.url ?? `m${i}`}`, platform: "reddit" as const, kind: "comment" as const, url: c.url ?? "", text: c.body, author: `u/${c.author}`, date: c.date, metrics: { score: c.score }, tags: ["organic mention"], title: `in: ${c.thread}` })), re2.id);
  }
  if (ranking.length) {
    const re3 = store.add({ source: "reddit", kind: "observation", title: `Reddit threads ranking on Google for "${brand}": ${ranking.length} (top: ${ranking[0]!.title})`, url: `https://www.google.com/search?q=${encodeURIComponent(`site:reddit.com "${brand}"`)}`, data: ranking });
    addContent(ctx, ranking.map(r => ({ id: `reddit:${String(r.url).match(/comments\/([a-z0-9]+)/)?.[1] ?? r.url}`, platform: "reddit" as const, kind: "thread" as const, url: r.url, title: r.title, text: r.snippet || undefined, author: r.subreddit ? `r/${r.subreddit}` : undefined, tags: ["ranks on Google"] })), re3.id);
  }
}

function threadItem(p: RedditPost, tags: string[]) {
  return { id: `reddit:${p.id}`, platform: "reddit" as const, kind: "thread" as const, url: p.url, title: p.title, author: `u/${p.author} · r/${p.subreddit}`, date: p.date, metrics: { score: p.score, comments: p.comments }, tags };
}
