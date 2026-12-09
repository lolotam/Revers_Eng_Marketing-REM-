import { scorecard, type ChannelScore } from "./analyze/scorecard.js";
import { runSource, skip, type Ctx } from "./context.js";
import { EvidenceStore, type ContentItem, type Evidence, type SourceRun, type Unknown } from "./evidence.js";
import { loadHarness } from "./harness.js";
import { collectAppleAds } from "./sources/apple-ads.js";
import { collectAppStore, collectHackerNews, collectWayback } from "./sources/free.js";
import { collectPaid } from "./sources/paid.js";
import type { LogoCandidate } from "./sources/html.js";
import { rankLogos } from "./sources/identity.js";
import { collectCommunity, collectFounders, mergeFounders, type Founder } from "./sources/people.js";
import { scrapeCreatorsFromEnv } from "./sources/scrapecreators.js";
import { collectSeo } from "./sources/seo.js";
import { collectSocial } from "./sources/social.js";
import { collectWebsite } from "./sources/website.js";
import { parseTarget, type Target } from "./target.js";

export type Area = "website" | "seo" | "history" | "apps" | "paid" | "social" | "founders" | "community";
export const AREAS: Area[] = ["website", "seo", "history", "apps", "paid", "social", "founders", "community"];

/** runSource labels that belong to each area (for stage error reporting). */
const RUN_LABELS: Record<Area, string[]> = {
  website: ["website"],
  seo: ["seo"],
  history: ["wayback"],
  apps: ["appstore", "apple_ads", "hackernews"],
  paid: ["paid"],
  social: ["social"],
  founders: ["founders"],
  community: ["community"],
};

export interface RunOptions {
  /** Limit to some areas (website always runs: it discovers handles for the rest). */
  only?: Area[];
  maxCredits?: number;
  /** Override discovered handles, e.g. { tiktok: "notionhq" }. */
  handles?: Ctx["found"]["socials"];
  /** GTM container ids to scan when the homepage blocks the server IP (max 2, validated). */
  gtmIds?: string[];
  log?: (msg: string) => void;
  /** Structured progress for UIs: website first, then the areas in parallel. */
  onStage?: (stage: "website" | Area, state: "start" | "done" | "error", detail?: string) => void;
  /** Optional prior bundle to resume from (skips areas that already succeeded). */
  resumeFrom?: EvidenceBundle;
  /** Called after website and after each area completes so partial runs can be checkpointed. */
  onCheckpoint?: (partial: EvidenceBundle) => void | Promise<void>;
  /** Abort signal to stop collection cleanly. */
  signal?: AbortSignal;
}

export interface EvidenceBundle {
  tool: { name: "reverse-engineer-marketing"; version: string };
  harness: { version: string; sha: string };
  target: Target;
  generatedAt: string;
  brand: string;
  discovered: Ctx["found"];
  scorecard: ChannelScore[];
  evidence: Evidence[];
  unknowns: Unknown[];
  sources: SourceRun[];
  credits: { scrapecreators: number | null };
  /** Posts, videos, ads and threads to review (not sent to the LLM). */
  content: ContentItem[];
  /** Brand logo (best first, UI falls through on load errors) and ranked founders. */
  identity: { logo?: string; logos: LogoCandidate[]; founders: Founder[] };
  /** GTM container ids the user supplied for this run (kept so a retry reuses them). */
  gtmIds?: string[];
}

export const VERSION = "0.1.0";

/**
 * GTM container ids the user can supply by hand (when the site blocks our server IP).
 * Trimmed, upper-cased, validated against /^GTM-[A-Z0-9]{4,9}$/, deduped, max 2.
 * Anything else is dropped silently — we never pass a raw string to a fetch.
 */
export function normalizeGtmIds(input: unknown): string[] {
  const raw: unknown[] = Array.isArray(input) ? input : typeof input === "string" ? [input] : [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    for (const part of item.split(/[\s,]+/)) {
      const id = part.trim().toUpperCase();
      if (!/^GTM-[A-Z0-9]{4,9}$/.test(id)) continue;
      if (!out.includes(id)) out.push(id);
    }
  }
  return out.slice(0, 2);
}

export async function reverseEngineer(input: string, opts: RunOptions = {}): Promise<EvidenceBundle> {
  const prev = opts.resumeFrom;
  const target = prev?.target ? { ...prev.target } : parseTarget(input);
  const store = new EvidenceStore();
  const sc = scrapeCreatorsFromEnv(opts.maxCredits ?? Number(process.env.REM_MAX_CREDITS ?? 50));
  const log = opts.log ?? (() => {});
  const manualGtmIds = normalizeGtmIds(opts.gtmIds);
  const ctx: Ctx = {
    target,
    store,
    sc,
    log,
    manualGtmIds,
    content: prev?.content ? [...prev.content] : [],
    found: prev?.discovered
      ? {
          ...prev.discovered,
          socials: { ...prev.discovered.socials, ...opts.handles },
          people: [...(prev.discovered.people ?? [])],
          appStoreIds: [...(prev.discovered.appStoreIds ?? [])],
          playIds: [...(prev.discovered.playIds ?? [])],
          logos: [...(prev.discovered.logos ?? [])],
          founderHints: [...(prev.discovered.founderHints ?? [])],
        }
      : { socials: { ...opts.handles }, people: [], appStoreIds: [], playIds: [], logos: [], founderHints: [] },
  };
  const prevSources = prev?.sources ?? [];
  const areaSucceeded = (labels: string[]) =>
    Boolean(prev) &&
    labels.some(l => prevSources.some(r => r.source === l && r.status !== "error")) &&
    !labels.some(l => prevSources.some(r => r.source === l && r.status === "error"));

  if (prev) {
    // Keep evidence, unknowns, and non-error SourceRuns so retried areas record fresh runs.
    store.hydrate({
      evidence: prev.evidence,
      unknowns: prev.unknowns,
      sources: prevSources.filter(r => r.status !== "error"),
    });
  }

  const harness = loadHarness();
  const generatedAt = prev?.generatedAt ?? new Date().toISOString();
  const prevCredits = prev?.credits?.scrapecreators ?? null;
  const buildBundle = (): EvidenceBundle => {
    const logos = rankLogos(ctx.found.logos, target.domain);
    const totalCredits = sc ? (prevCredits ?? 0) + sc.spent : prevCredits;
    return {
      tool: { name: "reverse-engineer-marketing", version: VERSION },
      harness: { version: harness.version, sha: harness.sha },
      target,
      generatedAt,
      brand: ctx.found.brandName ?? target.brand ?? target.domain ?? input,
      discovered: ctx.found,
      scorecard: scorecard(store),
      evidence: [...store.items],
      unknowns: [...store.unknowns],
      sources: [...store.runs],
      credits: { scrapecreators: totalCredits },
      content: [...ctx.content],
      identity: {
        logo: logos[0]?.url,
        logos,
        founders: (store.bySource("founders")[0]?.data as Founder[] | undefined) ?? mergeFounders(ctx.found.founderHints),
      },
      ...(manualGtmIds.length ? { gtmIds: manualGtmIds } : {}),
    };
  };

  const want = (a: Area) => !opts.only?.length || opts.only.includes(a);
  const stage = opts.onStage ?? (() => {});
  const timed = async (name: "website" | Area, labels: string[], fn: () => Promise<void>) => {
    if (opts.signal?.aborted) throw new Error("Aborted");
    if (areaSucceeded(labels)) {
      stage(name, "done");
      return;
    }
    stage(name, "start");
    const before = store.runs.length;
    await fn();
    const failed = store.runs.slice(before).filter(r => r.status === "error" && labels.includes(r.source));
    stage(name, failed.length ? "error" : "done", failed.map(f => f.reason).join("; ") || undefined);
    await opts.onCheckpoint?.(buildBundle());
  };

  // App-store links: resolve the developer website first, then scan it like any site.
  if (target.kind !== "website") {
    log("→ app store");
    await timed("apps", ["appstore"], () => runSource(ctx, "appstore", collectAppStore));
  }
  if (target.url) {
    log(`→ website ${target.url}`);
    await timed("website", ["website"], () => runSource(ctx, "website", collectWebsite));
  } else skip(ctx, "website", "no website found for this app");

  const jobs: [Area, string, () => Promise<void>][] = [
    ["seo", "seo", () => runSource(ctx, "seo", collectSeo)],
    ["history", "wayback", () => runSource(ctx, "wayback", collectWayback)],
    ["apps", "appstore + apple search ads + hacker news", async () => {
      if (target.kind === "website") await runSource(ctx, "appstore", collectAppStore);
      await Promise.all([runSource(ctx, "apple_ads", collectAppleAds), runSource(ctx, "hackernews", collectHackerNews)]);
    }],
    ["paid", "ad libraries", () => runSource(ctx, "paid", collectPaid)],
    ["social", "social accounts", () => runSource(ctx, "social", collectSocial)],
    ["founders", "founders", () => runSource(ctx, "founders", collectFounders)],
    ["community", "community", () => runSource(ctx, "community", collectCommunity)],
  ];
  await Promise.all(
    jobs.filter(([a]) => want(a) && target.url).map(([area, label, fn]) => {
      log(`→ ${label}`);
      return timed(area, RUN_LABELS[area], fn);
    }),
  );

  return buildBundle();
}

export { parseTarget } from "./target.js";
export { renderMarkdown } from "./report/markdown.js";
export { synthesize } from "./analyze/synthesize.js";
export { validateReport } from "./report/validate.js";
export type { ChannelScore } from "./analyze/scorecard.js";
export type { Evidence, Unknown } from "./evidence.js";
