// portfolio-autosync — Cloudflare Worker -> Bluluma CMS portfolio Draft (Inbox).
// Sony (Nov 30 2026): every new site Worker becomes its own portfolio entry, saved as DRAFT only.
// He publishes by hand. Each entry gets: desktop viewport, desktop full page, mobile full page,
// and up to 3 inner pages (from the header nav). Company (show_on) comes from the footer credit;
// industry categories come from the title + meta description (up to two).
//
// Auth: header x-nc-token (vault nc_ingest_token, used by pg_cron) OR Sony's signed-in JWT.
// POST { action: "run" }    -> discover new Workers, then process one pending site (if budget left)
// POST { action: "status" } -> queue counts + today's browser usage
// POST { action: "retry", worker: "name" } -> put one Worker back to pending
// Secrets: CF_API_TOKEN (Workers Scripts:Read + Browser Rendering:Edit). Account id is looked up.
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 3, prepare: false });
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CF_TOKEN = Deno.env.get("CF_API_TOKEN");
const CF = "https://api.cloudflare.com/client/v4";
const ADMIN = "sony@bluluma.com";
const CLIENT_ID = "b237218e-d944-4af0-87b2-09379102e53e"; // Bluluma Ecosystem
const BUCKET = "content-images";
// Free plan = 10 browser-minutes a day. Stay under it unless changed here.
const DAILY_BROWSER_MS = 540_000;
const ALL_SITES = ["bluluma", "sonykun", "swiftlift", "swiftsite", "shinya"];

// Workers that are apps/tools or Sony's own brand sites, not client portfolio pieces.
const SKIP: Record<string, string> = {
  "bluluma-content-hub": "CMS 本身", "bluluma-hq": "HQ 後台", "bluluma-realtor-cms": "Realtor CMS 後台",
  "bluluma-studio": "BluLuma Studio 工具", "partner-studio": "Partner 工具", "nightclerk": "NightClerk 產品站",
  "toyscope-admin": "ToyScope 後台", "toyscope-collector-hub": "ToyScope app", "kchen-timecard": "打卡 app",
  "agentaide": "app", "agent-assistant": "app", "audit-swiftlift": "工具", "ai-readiness-score": "問卷漏斗",
  "designpreview-home": "designpreview.dev 首頁", "swiftlift": "自己公司網站", "swiftsite": "自己公司網站",
  "sonykundesign": "自己公司網站", "shinya-ai": "欣耀公司網站", "giftcard-deals": "禮卡 app",
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-nc-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json", ...CORS } });

async function authorized(req: Request) {
  const [row] = await sql`select decrypted_secret from vault.decrypted_secrets where name='nc_ingest_token'`;
  if (row?.decrypted_secret && req.headers.get("x-nc-token") === row.decrypted_secret) return true;
  const auth = req.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return false;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: auth, apikey: ANON } });
  if (!res.ok) return false;
  return (await res.json())?.email === ADMIN;
}

// ---------- Cloudflare ----------
async function cf(path: string, init: RequestInit = {}) {
  const res = await fetch(`${CF}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${CF_TOKEN}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  return res;
}
async function cfJson(path: string) {
  const res = await cf(path);
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.success === false) throw new Error(`Cloudflare ${path}: ${res.status} ${JSON.stringify(j.errors ?? j).slice(0, 300)}`);
  return j.result;
}
let accountId: string | null = null;
async function account() {
  if (!accountId) {
    const accts = await cfJson("/accounts?per_page=50");
    if (!accts?.length) throw new Error("Cloudflare token sees no account");
    // The token can see several accounts; use the one that actually has Workers.
    let best: { id: string; n: number } | null = null;
    for (const a of accts) {
      const list = await cfJson(`/accounts/${a.id}/workers/scripts`).catch(() => []);
      const n = list?.length ?? 0;
      if (!best || n > best.n) best = { id: a.id, n };
    }
    accountId = best!.id;
  }
  return accountId!;
}

const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };

function splitName(name: string) {
  const m = name.match(/^(.*?)-(?:concept-|launch-|preview-)?([a-c])$/i);
  if (m) return { group: m[1], label: m[2].toUpperCase() };
  return { group: name, label: null as string | null };
}

async function discover() {
  const acct = await account();
  const [scripts, sub, domains] = await Promise.all([
    cfJson(`/accounts/${acct}/workers/scripts`),
    cfJson(`/accounts/${acct}/workers/subdomain`).catch(() => null),
    cfJson(`/accounts/${acct}/workers/domains`).catch(() => []),
  ]);
  const subdomain = sub?.subdomain ?? "sony-40b";
  const byService = new Map<string, string[]>();
  for (const d of domains ?? []) {
    const list = byService.get(d.service) ?? [];
    list.push(String(d.hostname).toLowerCase());
    byService.set(d.service, list);
  }

  // Every host already used anywhere in the CMS (all clients), so nothing is imported twice.
  const known = new Set<string>();
  const rows = await sql`select live_url u from portfolio_details where live_url is not null
    union all select url from portfolio_versions where url is not null
    union all select url from deployments where url is not null`;
  for (const r of rows) { const h = host(r.u); if (h) known.add(h); }
  const queued = new Set((await sql`select worker_name from portfolio_autosync`).map((r) => r.worker_name));

  let added = 0;
  for (const s of scripts ?? []) {
    const name: string = s.id;
    if (queued.has(name)) continue;
    const custom = (byService.get(name) ?? []).filter((h) => !h.startsWith("www."));
    const devUrl = `https://${name}.${subdomain}.workers.dev/`;
    const url = custom.length ? `https://${custom[0]}/` : devUrl;
    const { group, label } = splitName(name);
    let status = "pending", reason: string | null = null;
    if (SKIP[name]) { status = "skipped"; reason = SKIP[name]; }
    else if ([host(devUrl), ...custom.map((h) => h.replace(/^www\./, ""))].some((h) => known.has(h))) {
      status = "exists"; reason = "CMS 已經有這個網站";
    }
    await sql`insert into portfolio_autosync (worker_name, url, custom_domains, group_key, version_label, status, reason, worker_created_at)
      values (${name}, ${url}, ${custom}::text[], ${group}, ${label}, ${status}, ${reason}, ${s.created_on ?? null})
      on conflict (worker_name) do nothing`;
    if (status === "pending") added++;
  }
  return { workers: scripts?.length ?? 0, added };
}

// ---------- Browser Run ----------
const FREEZE_CSS = `*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition:none!important;scroll-behavior:auto!important}
[style*="opacity: 0"],[style*="opacity:0"]{opacity:1!important}
[style*="translate"],[style*="scale("]{transform:none!important}
.aos-init,[data-aos]{opacity:1!important;transform:none!important}`;
const WAKE_JS = `document.querySelectorAll('img[loading="lazy"]').forEach(i=>i.loading='eager');
(async()=>{const h=document.body.scrollHeight;for(let y=0;y<h;y+=600){window.scrollTo(0,y);await new Promise(r=>setTimeout(r,60));}window.scrollTo(0,0);})();`;

class Limited extends Error {}

async function usage() {
  const [u] = await sql`insert into portfolio_autosync_usage (day) values (current_date)
    on conflict (day) do update set day = excluded.day returning *`;
  return u as { browser_ms: number; calls: number; limited: boolean };
}
async function track(ms: number, limited = false) {
  await sql`update portfolio_autosync_usage set browser_ms = browser_ms + ${ms}, calls = calls + 1,
    limited = limited or ${limited} where day = current_date`;
}

function shotUrl(u: string) {
  const x = new URL(u);
  x.searchParams.set("screenshot", "1"); // sites with a promo slider show the generic slide
  return x.toString();
}

type Shot = { image: Uint8Array; html: string; ext: "webp" | "jpg" };

// WebP first; very long pages can pass WebP's 16383px limit, so fall back to JPEG.
async function browser(endpoint: "screenshot" | "snapshot", url: string, width: number, height: number, fullPage: boolean): Promise<Shot> {
  try { return await browserOnce(endpoint, url, width, height, fullPage, "webp"); }
  catch (e) {
    if (e instanceof Limited || !fullPage) throw e;
    return await browserOnce(endpoint, url, width, height, fullPage, "jpeg");
  }
}

async function browserOnce(endpoint: "screenshot" | "snapshot", url: string, width: number, height: number, fullPage: boolean, type: "webp" | "jpeg"): Promise<Shot> {
  const acct = await account();
  const ext = type === "webp" ? "webp" : "jpg";
  const body = {
    url: shotUrl(url),
    viewport: { width, height, deviceScaleFactor: 1 },
    gotoOptions: { waitUntil: "networkidle2", timeout: 45000 },
    addStyleTag: [{ content: FREEZE_CSS }],
    addScriptTag: [{ content: WAKE_JS }],
    waitForTimeout: 2500,
    screenshotOptions: { fullPage, type, quality: 82 },
  };
  const res = await cf(`/accounts/${acct}/browser-rendering/${endpoint}`, { method: "POST", body: JSON.stringify(body) });
  const ms = Math.round(Number(res.headers.get("x-browser-ms-used") ?? 0)) || 8000;
  if (res.status === 429) { await track(ms, true); throw new Limited("Browser Run 今日額度用完"); }
  await track(ms);
  if (!res.ok) throw new Error(`Browser Run ${endpoint} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  if (endpoint === "screenshot") {
    const image = new Uint8Array(await res.arrayBuffer());
    if (image.length < 2000) throw new Error("Browser Run returned an empty image");
    return { image, html: "", ext };
  }
  const j = await res.json();
  if (!j.success) throw new Error(`Browser Run snapshot failed: ${JSON.stringify(j.errors ?? j).slice(0, 300)}`);
  const bin = atob(j.result.screenshot);
  const image = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) image[i] = bin.charCodeAt(i);
  if (image.length < 2000) throw new Error("Browser Run returned an empty image");
  return { image, html: String(j.result.content ?? ""), ext };
}

function imgSize(b: Uint8Array): { w: number | null; h: number | null } {
  if (b[0] === 0xff && b[1] === 0xd8) { // JPEG: find SOF marker
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xc3) return { h: b[i + 5] << 8 | b[i + 6], w: b[i + 7] << 8 | b[i + 8] };
      i += 2 + (b[i + 2] << 8 | b[i + 3]);
    }
    return { w: null, h: null };
  }
  const tag = String.fromCharCode(...b.slice(12, 16));
  if (tag === "VP8X") return { w: 1 + (b[24] | b[25] << 8 | b[26] << 16), h: 1 + (b[27] | b[28] << 8 | b[29] << 16) };
  if (tag === "VP8 ") return { w: (b[26] | b[27] << 8) & 0x3fff, h: (b[28] | b[29] << 8) & 0x3fff };
  if (tag === "VP8L") {
    const n = b[21] | b[22] << 8 | b[23] << 16 | b[24] << 24;
    return { w: (n & 0x3fff) + 1, h: ((n >> 14) & 0x3fff) + 1 };
  }
  return { w: null, h: null };
}

async function upload(base: string, shot: Shot) {
  const path = `${base}.${shot.ext}`;
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SERVICE}`, "Content-Type": shot.ext === "webp" ? "image/webp" : "image/jpeg", "x-upsert": "true" },
    body: shot.image,
  });
  if (!res.ok) throw new Error(`Storage upload ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${path}?v=${Date.now()}`;
}

// ---------- HTML reading ----------
const decode = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'")
  .replace(/&quot;/g, '"').replace(/&nbsp;/g, " ").replace(/[▾▼▿⌄›»→↓]/g, " ").replace(/\s+/g, " ").trim();

function siteTitle(html: string, fallback: string) {
  const t = decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const first = t.split(/\s+[|–—·]\s+|\s+-\s+/)[0]?.trim();
  if (first && first.length >= 2 && first.length <= 80) return first;
  return fallback.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function navLinks(html: string, base: string) {
  const zone = html.match(/<header[\s\S]*?<\/header>/i)?.[0] ?? html.match(/<nav[\s\S]*?<\/nav>/i)?.[0] ?? "";
  const origin = new URL(base).origin;
  const out: { url: string; label: string }[] = [];
  const seen = new Set<string>(["/"]);
  for (const m of zone.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let u: URL;
    try { u = new URL(m[1], origin); } catch { continue; }
    if (u.origin !== origin) continue;
    const p = u.pathname.replace(/\/+$/, "") || "/";
    if (seen.has(p)) continue;
    if (/^\/(zh|zh-tw|zh-cn|zh-hant|zh-hans|ko|ja|fr|es|en|tw|cn)(\/|$)/i.test(p)) continue;
    if (/\.(pdf|jpg|png|webp|svg)$/i.test(p) || /login|sign-?in|admin|cart|account|privacy|terms/i.test(p)) continue;
    const label = decode(m[2]).slice(0, 60) || p.split("/").pop()!.replace(/-/g, " ");
    seen.add(p);
    out.push({ url: origin + p, label });
    if (out.length >= 3) break;
  }
  return out;
}

function detectBrand(html: string, label: string | null) {
  const foot = (html.match(/<footer[\s\S]*?<\/footer>/i)?.[0] ?? html.slice(-8000)).toLowerCase();
  const hits: string[] = [];
  if (/bluluma/.test(foot)) hits.push("bluluma");
  if (/sonykun/.test(foot)) hits.push("sonykun");
  if (/swiftlift/.test(foot)) hits.push("swiftlift");
  if (/swiftsite/.test(foot)) hits.push("swiftsite");
  if (/shinya|欣耀/.test(foot)) hits.push("shinya");
  if (hits.length) return { showOn: hits, sure: true, why: `footer credit：${hits.join(" + ")}` };
  if (label) return { showOn: ["swiftlift", "swiftsite"], sure: true, why: `沒有 footer credit，是 ${label} 版本 preview → SwiftLift + SwiftSite case study` };
  return { showOn: ALL_SITES, sure: false, why: "找不到 footer credit — 先勾全部網站，請確認" };
}

// Industry categories (CMS categories.slug). A site can match two; the
// title + meta description decide, so body copy can't add noise.
const CATEGORY_RULES: [string, RegExp][] = [
  ["dental-healthcare", /dental|dentist|orthodont|clinic|medical|health ?care|physio|chiropract|acupunct|naturopath|pharma|optometr|therap|rmt\b/i],
  ["realtor", /realtor|realty|real estate agent|rem?ax|exp realty|royal lepage|homes? for sale|mls/i],
  ["real-estate-development-pre-sale", /pre-?sale|presale|condo development|townhomes? development|new development/i],
  ["restaurant-food-beverage", /restaurant|sushi|ramen|cafe|caf\u00e9|coffee|\btea\b|bakery|bistro|kitchen|chicken|pizza|bbq|food|beverage|brew|catering|menu|nutra|supplement/i],
  ["construction-architecture-development", /construct|architect|renovat|remodel|contractor|builders?\b|roofing|plumb|electric(al|ian)|landscap|interior design/i],
  ["beauty-salon-spa-wellness", /salon|\bspa\b|beauty|hair|nail|lash|brow|massage|wellness|aesthetic|skin ?care|barber/i],
  ["pet-services", /\bdogs?\b|\bpets?\b|\bcats?\b|puppy|groom|kennel|veterinar|canine|rescue/i],
  ["education-school-training", /school|education|academy|tutor|learning|college|university|kindergarten|montessori/i],
  ["travel-tourism", /travel|\btours?\b|tourism|hotel|resort|lodge|vacation|guesthouse/i],
  ["tattoo-creative-industry", /tattoo|artist|\bart\b|gallery|photograph|studio of|illustrat|design studio|florist|flower/i],
  ["fitness-sports", /fitness|\bgym\b|boxing|yoga|pilates|martial|crossfit|personal train|sports?\b|swim/i],
  ["e-commerce-online-store", /shop now|online store|e-?commerce|add to cart|free shipping|shopify|\bstore\b/i],
  ["events-entertainment", /\bevents?\b|festival|theatre|theater|wedding|celebration|entertainment|concert/i],
  ["automotive", /auto ?(repair|body|service)|automotive|car wash|mechanic|tires?\b|detailing/i],
  ["professional-services-corporate", /accounting|\bcpa\b|account(ant|ing)|\blaw\b|lawyer|legal|consult|capital|finance|insurance|agency|media|marketing|corporate|solutions|logistics|manufactur|import|export/i],
];

function detectCategories(html: string) {
  const title = decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const desc = decode(
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1] ??
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i)?.[1] ?? "",
  );
  const h1 = decode(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "");
  const text = `${title} ${desc} ${h1}`;
  const hits = CATEGORY_RULES.filter(([, re]) => re.test(text)).map(([slug]) => slug);
  // Pet "training" is not Education; a dental/health clinic is not Beauty.
  const out = hits.filter((slug) =>
    !(slug === "education-school-training" && hits.includes("pet-services")) &&
    !(slug === "beauty-salon-spa-wellness" && hits.includes("dental-healthcare") && !/salon|spa|hair|nail|beauty|wellness/i.test(title)));
  return out.slice(0, 2);
}

// ---------- import one site ----------
async function processOne() {
  const [job] = await sql`update portfolio_autosync set attempts = attempts + 1
    where worker_name = (select worker_name from portfolio_autosync where status='pending'
      order by worker_created_at desc nulls last limit 1 for update skip locked)
    returning *`;
  if (!job) return { processed: null };
  try {
    const url: string = job.url;
    const label: string | null = job.version_label;
    const dir = `${CLIENT_ID}/portfolio/${job.group_key}`;
    const pre = `${(label ?? "main").toLowerCase()}-autosync`;

    // 1) desktop full page + rendered HTML
    const full = await browser("snapshot", url, 1440, 900, true);
    const html = full.html;
    if (!/<body/i.test(html) || html.length < 800) throw new Error("首頁不是正常網頁");
    const title = siteTitle(html, job.group_key) + (label ? ` - ${label}` : "");
    const brand = detectBrand(html, label);
    const pages = navLinks(html, url);
    const cats = detectCategories(html);

    // 2) desktop viewport, mobile full page, inner pages
    const [desk, mob] = await Promise.all([
      browser("screenshot", url, 1440, 900, false),
      browser("screenshot", url, 390, 844, true),
    ]);
    const inner: { label: string; shot: Shot }[] = [];
    for (const p of pages) {
      try { inner.push({ label: p.label, shot: await browser("screenshot", p.url, 1440, 900, true) }); }
      catch (e) { if (e instanceof Limited) throw e; }
    }

    const deskUrl = await upload(`${dir}/${pre}-desktop`, desk);
    const fullUrl = await upload(`${dir}/${pre}-full`, full);
    const mobUrl = await upload(`${dir}/${pre}-mobile`, mob);
    const innerUrls = [];
    for (let i = 0; i < inner.length; i++) {
      innerUrls.push({ ...inner[i], url: await upload(`${dir}/${pre}-page-${i + 1}`, inner[i].shot) });
    }

    const note = `Auto-imported ${new Date().toISOString().slice(0, 10)} from Cloudflare Worker "${job.worker_name}".\n` +
      `公司判斷：${brand.why}${brand.sure ? "" : "\n⚠ 待確認：請在 Show on 勾對的網站"}\n` +
      `分類：${cats.length ? cats.join(" + ") : "⚠ 判斷不出來，請手動選分類"}`;

    const contentId = await sql.begin(async (tx) => {
      let slug = job.worker_name as string;
      const [dup] = await tx`select 1 from content_items where client_id=${CLIENT_ID} and content_type='portfolio' and slug=${slug}`;
      if (dup) slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
      const [ci] = await tx`insert into content_items (client_id, content_type, title, slug, status, featured_image_url, show_on, sort_order)
        values (${CLIENT_ID}, 'portfolio', ${title}, ${slug}, 'draft', ${deskUrl}, ${brand.showOn}::text[], 0) returning id`;
      await tx`insert into portfolio_details (content_id, live_url, services, internal_notes)
        values (${ci.id}, ${url}, ${["Website Design"]}::text[], ${note})`;
      await tx`insert into portfolio_versions (content_id, label, url, screenshot_url, screenshot_mobile_url, screenshot_full_url, sort_order)
        values (${ci.id}, ${label ?? "Main"}, ${url}, ${deskUrl}, ${mobUrl}, ${fullUrl}, 0)`;
      for (let i = 0; i < innerUrls.length; i++) {
        const s = imgSize(innerUrls[i].shot.image);
        await tx`insert into media_assets (client_id, content_id, file_url, file_type, caption, alt_text, sort_order, width_px, height_px)
          values (${CLIENT_ID}, ${ci.id}, ${innerUrls[i].url}, 'page_screenshot', ${innerUrls[i].label},
            ${`${title} — ${innerUrls[i].label}`}, ${i + 1}, ${s.w}, ${s.h})`;
      }
      if (cats.length) {
        await tx`insert into content_categories (content_id, category_id)
          select ${ci.id}, id from categories where client_id=${CLIENT_ID} and category_type='portfolio'
            and slug = any(${cats}::text[])`;
      }
      const ms = imgSize(mob.image);
      await tx`insert into media_assets (client_id, content_id, file_url, file_type, caption, alt_text, sort_order, width_px, height_px)
        values (${CLIENT_ID}, ${ci.id}, ${mobUrl}, 'mobile_screenshot', 'Mobile', ${`${title} — mobile`}, 99,
          ${ms.w}, ${ms.h})`;
      await tx`update portfolio_autosync set status='done', content_id=${ci.id}, brand_detected=${brand.showOn}::text[],
        reason=${brand.sure ? null : "公司待確認"}, processed_at=now() where worker_name=${job.worker_name}`;
      return ci.id as string;
    });
    return { processed: job.worker_name, title, showOn: brand.showOn, categories: cats, pages: innerUrls.length, contentId };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof Limited) {
      await sql`update portfolio_autosync set attempts = greatest(attempts - 1, 0) where worker_name=${job.worker_name}`;
      return { processed: null, limited: true };
    }
    const giveUp = job.attempts >= 3 || msg.startsWith("首頁不是正常網頁");
    await sql`update portfolio_autosync set status = ${giveUp ? "error" : "pending"}, reason=${msg.slice(0, 400)},
      processed_at = now() where worker_name=${job.worker_name}`;
    return { processed: null, error: msg, worker: job.worker_name };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  if (!(await authorized(req))) return json({ error: "auth" }, 401);
  const body = await req.json().catch(() => ({}));
  const action = body.action ?? "run";

  if (action === "status") {
    const counts = await sql`select status, count(*)::int n from portfolio_autosync group by status`;
    return json({ ok: true, counts, today: await usage(), hasToken: !!CF_TOKEN });
  }
  if (action === "retry" && body.worker) {
    await sql`update portfolio_autosync set status='pending', attempts=0, reason=null where worker_name=${body.worker}`;
    return json({ ok: true });
  }
  if (!CF_TOKEN) return json({ ok: false, error: "CF_API_TOKEN secret not set" }, 500);

  const found = await discover();
  const u = await usage();
  if (u.limited || u.browser_ms >= DAILY_BROWSER_MS) return json({ ok: true, ...found, skipped: "daily browser budget used" });
  const result = await processOne();
  return json({ ok: true, ...found, ...result });
});
