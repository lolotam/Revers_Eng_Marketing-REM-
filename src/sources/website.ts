import type { Ctx } from "../context.js";
import { clip, fetchText, type FetchedPage } from "../http.js";
import { brandFromDomain } from "../target.js";
import { detectBotWall, extractAppIds, extractFounderNames, extractPeople, extractSocials, extractUtms, pageFacts, pickKeyPages, pricingSignals, visibleText } from "./html.js";
import { detectTags, mergeTags, type DetectedTag } from "./tracking.js";

const PROOF = [
  /trusted by [^.]{3,60}/i,
  /(?:over|more than|\d[\d,.]*\+?)\s?(?:k|m|million|thousand)?\s?(?:users|customers|teams|companies|creators|founders|downloads|people)[^.]{0,40}/i,
  /as (?:seen|featured) (?:on|in)[^.]{0,80}/i,
  /#1 product of the (?:day|week|month)/i,
  /backed by [^.]{3,60}/i,
  /\d(?:\.\d)?\s?(?:stars?|★)[^.]{0,40}(?:reviews|ratings)/i,
];

/** Homepage statuses that mean "the site blocked us", not "the page is gone". */
const BLOCKED_STATUSES = new Set([403, 405, 503]);

export async function collectWebsite(ctx: Ctx): Promise<void> {
  const { target, store } = ctx;
  if (!target.url) throw new Error("no website URL for this target");
  // GTM container ids the user supplied by hand (used when the homepage blocks our server IP).
  const manualIds = ctx.manualGtmIds ?? [];

  // A blocked homepage (Cloudflare / WAF) must not kill the run: with a supplied GTM id we
  // still read the tags from that container, and the other areas keep running.
  let home: FetchedPage;
  try {
    home = await fetchText(target.url);
  } catch (err) {
    if (!manualIds.length) throw new Error(`homepage request failed — ${errMsg(err)}`);
    await collectFromSuppliedGtm(ctx, target.url, manualIds, `request failed (${errMsg(err)})`);
    return;
  }
  if (home.status >= 400) {
    if (manualIds.length && BLOCKED_STATUSES.has(home.status)) {
      await collectFromSuppliedGtm(ctx, target.url, manualIds, `HTTP ${home.status}`);
      return;
    }
    throw new Error(`homepage returned HTTP ${home.status} — blocked by site WAF/Cloudflare from the server IP; run locally or provide the GTM container ID`);
  }
  // A 200 that is really a challenge page (Amazon "Robot Check", Cloudflare, …) is a
  // block, not a homepage: everything we would read from it would be a false negative.
  const homeWall = detectBotWall({ status: home.status, body: home.body, contentType: home.contentType });
  if (homeWall) {
    if (manualIds.length) {
      await collectFromSuppliedGtm(ctx, target.url, manualIds, `bot-check page (${homeWall})`);
      return;
    }
    throw new Error(`homepage served a bot-check page (${homeWall}) — blocked from the server IP; run locally or provide the GTM container ID`);
  }
  const finalUrl = home.finalUrl;
  // Follow the redirect: ads, SEO and history should look at the domain they actually use.
  const finalHost = new URL(finalUrl).hostname.replace(/^www\./, "").toLowerCase();
  if (target.domain && finalHost !== target.domain && !finalHost.endsWith(`.${target.domain}`)) {
    target.aliases = [...new Set([...(target.aliases ?? []), target.domain])];
    target.domain = finalHost;
    target.url = new URL(finalUrl).origin;
  }
  const facts = pageFacts(home.body, finalUrl);
  const text = visibleText(home.body);

  // Brand name: og:site_name > JSON-LD Organization name > first title segment.
  const titleBrand = facts.title.split(/\s[|–—:-]\s/)[0]?.trim();
  // The way the site itself writes the domain label ("DansUGC", not "Dansugc") beats our guess.
  const label = target.domain!.split(".")[0]!;
  const written = `${facts.title} ${facts.siteName ?? ""} ${facts.description} ${text.slice(0, 4000)}`.match(new RegExp(`(?<![A-Za-z0-9])${label.replace(/[^a-z0-9-]/gi, "")}(?![A-Za-z0-9])`, "i"))?.[0];
  ctx.found.brandName = facts.siteName || (titleBrand && titleBrand.length <= 30 ? titleBrand : undefined) || (written && /[A-Z]/.test(written) ? written : undefined) || target.brand || brandFromDomain(target.domain!);
  target.brand = ctx.found.brandName;

  ctx.found.logos.push(...facts.logos);
  for (const f of facts.jsonLdFounders) ctx.found.founderHints.push({ name: f.name, role: f.role, source: "jsonld", url: finalUrl, linkedin: f.url?.includes("linkedin.com/in/") ? f.url : undefined });
  for (const f of extractFounderNames(text, ctx.found.brandName)) ctx.found.founderHints.push({ ...f, source: "website_text", url: finalUrl });

  const allLinks = [...facts.links, ...facts.sameAs];
  ctx.found.socials = { ...extractSocials(allLinks), ...ctx.found.socials };
  ctx.found.people = [...new Set([...ctx.found.people, ...extractPeople(allLinks)])];
  const apps = extractAppIds(allLinks);
  ctx.found.appStoreIds = [...new Set([...ctx.found.appStoreIds, ...apps.apple])];
  ctx.found.playIds = [...new Set([...ctx.found.playIds, ...apps.play])];
  ctx.found.countryHint ??= detectCountryHint(target.domain, home.body, text, ctx.found.socials);

  store.add({
    source: "website",
    kind: "observation",
    title: `Homepage positioning: "${clip(facts.h1[0] || facts.title, 120)}"`,
    url: finalUrl,
    data: {
      title: facts.title,
      metaDescription: facts.description,
      h1: facts.h1,
      h2: facts.h2,
      ctas: facts.ctas,
      lang: facts.lang,
      wordCount: facts.wordCount,
      socialProof: PROOF.map(re => text.match(re)?.[0]).filter(Boolean).map(s => clip(s, 120)),
      rating: facts.rating,
      jsonLdTypes: facts.jsonLdTypes,
    },
  });

  store.add({
    source: "website",
    kind: "observation",
    title: `Linked channels: ${Object.keys(ctx.found.socials).join(", ") || "none found"}`,
    url: finalUrl,
    data: { socials: ctx.found.socials, people: ctx.found.people, appStoreIds: ctx.found.appStoreIds, playIds: ctx.found.playIds },
  });

  const utms = extractUtms(facts.links);
  if (utms.length)
    store.add({ source: "website", kind: "observation", title: `${utms.length} tagged links (utm/ref) on homepage`, url: finalUrl, data: utms });

  // Tracking: page HTML + GTM containers (found on the page or supplied by the user) + main SPA bundles.
  let tags = detectTags(home.body);
  const pageGtmIds = tags.find(t => t.id === "gtm")?.ids ?? [];
  const bundleUrls = [...home.body.matchAll(/<script[^>]*\bsrc=["']([^"']+\.js(?:\?[^"']*)?)["']/gi)]
    .map(m => {
      try {
        return new URL(m[1]!, finalUrl).toString();
      } catch {
        return "";
      }
    })
    .filter(u => u && (u.includes("/_app") || u.includes("/main") || u.includes("/app-") || u.includes("theme") || u.includes("scripts.js")))
    .slice(0, 2);
  const [containers, bundles] = await Promise.all([
    scanGtmContainers([...new Set([...pageGtmIds.slice(0, 2), ...manualIds])], manualIds),
    Promise.allSettled(
      bundleUrls.map(async u => {
        const r = await fetchText(u, { timeoutMs: 12_000, maxBytes: 2_500_000 });
        return r.status === 200 ? detectTags(r.body, "bundle") : [];
      }),
    ),
  ]);
  const extraGtm = bundles.flatMap(b => (b.status === "fulfilled" ? b.value.find(t => t.id === "gtm")?.ids ?? [] : [])).filter(id => !pageGtmIds.includes(id) && !manualIds.includes(id));
  if (extraGtm.length) containers.push(...(await scanGtmContainers(extraGtm.slice(0, 2))));
  const gtmIds = [...new Set([...pageGtmIds, ...manualIds, ...extraGtm])];
  tags = mergeTags(
    tags,
    ...containers.map(c => c.filter(t => t.id !== "gtm")),
    ...bundles.flatMap(b => (b.status === "fulfilled" ? [b.value] : [])),
  );
  addTracking(ctx, tags, finalUrl, gtmIds, manualIds, true);
  registerPixelUnknowns(ctx, tags, true);

  // Key pages: pricing / about / affiliate / demo tell monetization + motion.
  const keyPages = pickKeyPages(finalUrl, facts.links);
  store.add({ source: "website", kind: "observation", title: `Key pages found: ${Object.keys(keyPages).join(", ") || "none"}`, url: finalUrl, data: keyPages });

  const wanted = (["pricing", "about", "affiliate", "demo"] as const).filter(k => keyPages[k]);
  const pages = await Promise.allSettled(wanted.map(k => fetchText(keyPages[k]!, { timeoutMs: 12_000 })));
  let pricingText = /pricing|plans/i.test(finalUrl) ? text : "";
  let pricingBlocked: string | undefined;
  pages.forEach((p, i) => {
    const kind = wanted[i]!;
    if (p.status !== "fulfilled" || p.value.status >= 400) return;
    // A key page that answers with a challenge page was not read: skip it instead of
    // turning the wall into "no pricing page", "no affiliate program", …
    const wall = detectBotWall({ status: p.value.status, body: p.value.body, contentType: p.value.contentType });
    if (wall) {
      ctx.store.unknown({
        channel: "website",
        reason: `Key page /${kind} served a bot-check page (${wall}) — that page was not read`,
        manualCheck: p.value.finalUrl,
      });
      if (kind === "pricing") pricingBlocked = wall;
      return;
    }
    const html = p.value.body;
    const pf = pageFacts(html, p.value.finalUrl);
    const body = visibleText(html);
    if (kind === "pricing") pricingText = body;
    if (kind === "about") {
      ctx.found.people = [...new Set([...ctx.found.people, ...extractPeople(pf.links)])];
      for (const f of pf.jsonLdFounders) ctx.found.founderHints.push({ name: f.name, role: f.role, source: "jsonld", url: p.value.finalUrl });
      for (const f of extractFounderNames(body, ctx.found.brandName)) ctx.found.founderHints.push({ ...f, source: "website_text", url: p.value.finalUrl });
      store.add({ source: "website", kind: "observation", title: "About/team page", url: p.value.finalUrl, data: { h1: pf.h1, h2: pf.h2, excerpt: clip(body, 1200), linkedinPeople: extractPeople(pf.links) } });
    }
    if (kind === "affiliate")
      store.add({ source: "website", kind: "observation", title: "Affiliate / partner program page exists", url: p.value.finalUrl, data: { h1: pf.h1, h2: pf.h2, excerpt: clip(body, 800), commission: body.match(/\d{1,2}\s?%[^.]{0,60}(?:commission|recurring|lifetime|revenue)/i)?.[0] } });
    if (kind === "demo")
      store.add({ source: "website", kind: "observation", title: "Demo / contact-sales page exists", url: p.value.finalUrl, data: { h1: pf.h1, ctas: pf.ctas } });
  });

  const pricing = pricingSignals(pricingText || text);
  store.add({
    source: "website",
    kind: "derivation",
    title: `Monetization: ${pricingBlocked ? `unknown — pricing page served a bot-check page (${pricingBlocked})` : describePricing(pricing)}`,
    url: keyPages.pricing ?? finalUrl,
    data: { ...pricing, pricingPageFound: Boolean(keyPages.pricing), pricingPageUnknown: Boolean(pricingBlocked) },
  });
}

function addTracking(ctx: Ctx, tags: DetectedTag[], url: string, gtmIds: string[], manualIds: string[] = [], homepageSeen = true): void {
  const pixels = tags.filter(t => t.category === "ads_pixel" || t.category === "attribution");
  ctx.store.add({
    source: "tracking",
    kind: "observation",
    title: pixels.length
      ? `Ad/attribution pixels: ${pixels.map(p => p.name).join(", ")}`
      : homepageSeen
        ? "No ad pixels detected on homepage (or loaded server-side)"
        : "Ad/attribution pixels: none found in the supplied GTM container (the homepage itself was blocked)",
    url,
    data: {
      pixels,
      gtmContainersScanned: gtmIds.slice(0, 4),
      ...(manualIds.length ? { supplied: "user", suppliedGtmIds: manualIds } : {}),
    },
  });
  const rest = tags.filter(t => !pixels.includes(t));
  if (rest.length) {
    const byCat: Record<string, string[]> = {};
    for (const t of rest) (byCat[t.category] ??= []).push(t.name + (t.ids.length ? ` (${t.ids.join(", ")})` : ""));
    ctx.store.add({ source: "tracking", kind: "observation", title: `Marketing stack: ${rest.map(t => t.name).join(", ")}`, url, data: { byCategory: byCat, tags: rest } });
  }
}

/**
 * The homepage is blocked but the user gave us a GTM container id: read the tags out of it,
 * record that the homepage evidence is missing, and let the other areas keep running.
 */
async function collectFromSuppliedGtm(ctx: Ctx, url: string, manualIds: string[], detail: string): Promise<void> {
  ctx.store.unknown({
    channel: "website",
    reason: `Homepage blocked — ${detail} — likely WAF/Cloudflare blocking the server IP; run locally for full homepage evidence`,
    manualCheck: url,
  });
  const containers = await scanGtmContainers(manualIds, manualIds);
  const tags = mergeTags(...containers.map(c => c.filter(t => t.id !== "gtm")));
  addTracking(ctx, tags, url, manualIds, manualIds, false);
  registerPixelUnknowns(ctx, tags, false);
}

/** Fetch GTM containers and return the tags found in each. Tags only visible in a user-supplied container are marked. */
async function scanGtmContainers(ids: string[], manualIds: string[] = []): Promise<DetectedTag[][]> {
  const settled = await Promise.allSettled(
    ids.map(async id => {
      const r = await fetchText(`https://www.googletagmanager.com/gtm.js?id=${id}`, { timeoutMs: 12_000 });
      if (r.status !== 200) return [];
      const tags = detectTags(r.body, id);
      return manualIds.includes(id) ? tags.map(t => ({ ...t, supplied: "user" as const })) : tags;
    }),
  );
  return settled.flatMap(s => (s.status === "fulfilled" ? [s.value] : []));
}

/** A pixel we did not find is an Unknown, never "they don't run ads" (evidence contract). */
function registerPixelUnknowns(ctx: Ctx, tags: DetectedTag[], homepageSeen: boolean): void {
  const ids = new Set(tags.map(t => t.id));
  const where = homepageSeen ? "on the homepage or in its GTM container" : "in the supplied GTM container (the homepage was blocked)";
  if (!ids.has("snap_pixel")) ctx.store.unknown({ channel: "paid_snapchat", reason: `No Snap Pixel found ${where}; check the Snap Ads Gallery by hand`, manualCheck: "https://adsgallery.snap.com/" });
  if (!ids.has("x_pixel")) ctx.store.unknown({ channel: "paid_x", reason: `No X pixel found ${where}; check the X Ads Repository by hand`, manualCheck: "https://ads.x.com/ads-repository" });
  if (!tags.some(t => t.implies === "paid_programmatic")) ctx.store.unknown({ channel: "paid_programmatic", reason: `No programmatic tag (Criteo / DV360 / RTB House) found ${where}; programmatic buys have no public ad library` });
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function detectCountryHint(domain: string | undefined, rawHtml: string, text: string, socials: Record<string, string | undefined>): string | undefined {
  const tld = domain?.split(".").pop()?.toLowerCase();
  const tldMap: Record<string, string> = {
    kw: "Kuwait",
    sa: "Saudi Arabia",
    ae: "United Arab Emirates",
    eg: "Egypt",
    qa: "Qatar",
    bh: "Bahrain",
    om: "Oman",
    jo: "Jordan",
  };
  if (tld && tldMap[tld]) return tldMap[tld];
  const handleHint = Object.values(socials).find(v => v && /\.kw$|_kw$|kw$/i.test(v));
  if (handleHint && /\.kw$|_kw$/i.test(handleHint)) return "Kuwait";
  const sample = `${rawHtml.slice(0, 40_000)} ${text.slice(0, 8000)}`;
  const checks: [RegExp, string][] = [
    [/\bKuwait\b|\bKWD\b|\+965\b|الكويت/i, "Kuwait"],
    [/\bSaudi Arabia\b|\bRiyadh\b|\bSAR\b|\+966\b|السعودية/i, "Saudi Arabia"],
    [/\bDubai\b|\bAbu Dhabi\b|\bUAE\b|\bAED\b|\+971\b|الإمارات/i, "United Arab Emirates"],
    [/\bCairo\b|\bEgypt\b|\bEGP\b|\+20\b|مصر/i, "Egypt"],
    [/\bDoha\b|\bQatar\b|\bQAR\b|\+974\b|قطر/i, "Qatar"],
  ];
  for (const [re, name] of checks) if (re.test(sample)) return name;
  return undefined;
}

function describePricing(p: ReturnType<typeof pricingSignals>): string {
  const bits: string[] = [];
  if (p.freePlan) bits.push("free plan");
  if (p.freeTrial) bits.push(p.trialDays ? `${p.trialDays}-day trial` : "free trial");
  if (p.prices.length) bits.push(`prices ${p.prices.slice(0, 4).join(", ")}`);
  if (p.perSeat) bits.push("per seat");
  if (p.usageBased) bits.push("usage/credits");
  if (p.lifetimeDeal) bits.push("lifetime deal");
  if (p.contactSales) bits.push("sales-assisted tier");
  return bits.join(" · ") || "no public pricing found";
}
