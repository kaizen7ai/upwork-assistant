import { createFeed, deleteFeed, findFeedByFilter, getFeed, listFeeds, logIgnored, markChecked, saveJob, updateFeed } from "./db.ts";
import { fetchProjects, hasToken, listFilters, type Credits, type Project } from "./vollna.ts";

const time = () => new Date().toLocaleTimeString();

/** Vollna allows 30 requests/min per team, so feeds are checked at most once a minute each. */
const MIN_INTERVAL = 60;

/** Credits reported by the most recent API response. */
export let credits: Credits | null = null;

/** Jobs asked for per check. The first check after a feed is added, edited or the app starts asks for more
 *  (Vollna's maximum is 100), so a new feed starts with some history and jobs posted while the app was off aren't missed. */
const LIMIT = 20;
const FIRST_LIMIT = 100;

/** Jobs not worth looking at: the client has spent nothing, payment isn't verified, and there's no rate or budget.
 *  All three together. These are never saved, so they're never scored or sent to Claude.
 *  (Vollna leaves paymentMethodVerified out when it's false, and totalSpent is "" or e.g. "28.4k".) */
export function isIgnored(p: Project) {
  const c = p.clientDetails ?? {};
  const spentNothing = !(parseFloat(String(c.totalSpent ?? "").replace(/[^0-9.]/g, "")) > 0);
  const notVerified = c.paymentMethodVerified !== true;
  const b = p.budgetRaw;
  const noBudget = !b || b.type === "no"
    || (b.type === "fixed" && !(Number(b.fixedAmount) > 0))
    || (b.type === "hourly" && !(Number(b.hourlyMin) > 0) && !(Number(b.hourlyMax) > 0));
  return spentNothing && notVerified && noBudget;
}

const timers = new Map<number, NodeJS.Timeout>();
const running = new Set<number>();
const firstCheck = new Set<number>(); // feeds whose first check hasn't succeeded yet

async function poll(id: number) {
  if (running.has(id)) return; // a slow request is still going
  const feed = getFeed(id);
  if (!feed || !feed.enabled) return;
  running.add(id);
  try {
    const first = firstCheck.has(id);
    const r = await fetchProjects(feed.filter_id, first ? FIRST_LIMIT : LIMIT);
    if (r.credits) credits = r.credits;
    const current = getFeed(id);
    if (!current || !current.enabled || current.filter_id !== feed.filter_id) return; // removed, paused or changed meanwhile
    // Oldest first, so ids grow in posting order.
    const projects = [...r.projects].sort((a, b) => (a.publishedTimestamp ?? 0) - (b.publishedTimestamp ?? 0));
    const ignored = projects.filter((p) => isIgnored(p) && logIgnored(current, p)).length; // newly ignored, for the Stats page
    const added = projects.filter((p) => !isIgnored(p) && saveJob(current, p));
    markChecked(id, null);
    if (first) firstCheck.delete(id); // a failed first check is retried with the large limit
    console.log(`[${time()}] ${current.name}: ${projects.length} returned, ${added.length} new${ignored ? `, ${ignored} ignored (no spend, unverified, no budget)` : ""}${credits ? ` · ${credits.remaining} credits left` : ""}`);
    for (const p of added) console.log(`   + ${p.title}`);
  } catch (e) {
    const msg = (e as Error).message;
    if (getFeed(id)) markChecked(id, msg);
    console.error(`[${time()}] ${feed.name}: failed (${msg}), retrying next interval`);
  } finally {
    running.delete(id);
  }
}

/** (Re)starts or stops the timer for a feed to match what's stored. */
function schedule(id: number) {
  clearInterval(timers.get(id));
  timers.delete(id);
  const feed = getFeed(id);
  if (!feed || !feed.enabled) { firstCheck.delete(id); return; }
  firstCheck.add(id);
  poll(id);
  timers.set(id, setInterval(() => poll(id), feed.interval_sec * 1000));
}

export function startCollecting() {
  if (!hasToken()) return 0;
  const feeds = listFeeds();
  for (const f of feeds) schedule(f.id);
  return feeds.filter((f) => f.enabled).length;
}

// ---------- add / edit / remove ----------

type FeedInput = { name?: string; filterId?: number; intervalSec?: number; enabled?: boolean };

const cleanInterval = (n: unknown, fallback: number) => Math.max(MIN_INTERVAL, Math.min(3600, Math.round(Number(n)) || fallback));

/** Confirms the filter exists in the Vollna account and returns its name. Doesn't use credits. */
async function checkFilter(filterId: unknown) {
  const id = Number(filterId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("Choose a Vollna filter");
  const filter = (await listFilters()).find((f) => f.id === id);
  if (!filter) throw new Error(`Filter ${id} isn't in your Vollna account`);
  return filter;
}

export async function addFeed(input: FeedInput) {
  const filter = await checkFilter(input.filterId);
  const existing = findFeedByFilter(filter.id);
  if (existing) throw new Error(`This filter is already added as "${existing.name}"`);
  const name = input.name?.trim() || filter.name;
  const id = createFeed(name, filter.id, cleanInterval(input.intervalSec, 60));
  console.log(`[${time()}] Added feed "${name}" (Vollna filter ${filter.id})`);
  schedule(id);
  return getFeed(id)!;
}

export async function editFeed(id: number, input: FeedInput) {
  const feed = getFeed(id);
  if (!feed) throw new Error("Feed not found");
  const next = {
    name: input.name !== undefined ? input.name.trim() || feed.name : feed.name,
    filter_id: input.filterId !== undefined ? Number(input.filterId) : feed.filter_id,
    interval_sec: input.intervalSec !== undefined ? cleanInterval(input.intervalSec, feed.interval_sec) : feed.interval_sec,
    enabled: input.enabled !== undefined ? Number(input.enabled) : feed.enabled,
  };
  if (next.filter_id !== feed.filter_id) {
    await checkFilter(next.filter_id);
    const other = findFeedByFilter(next.filter_id);
    if (other) throw new Error(`That filter is already used by "${other.name}"`);
  }
  updateFeed(id, next);
  console.log(`[${time()}] Updated feed "${next.name}"${next.enabled ? "" : " (paused)"}`);
  schedule(id);
  return getFeed(id)!;
}

export function removeFeed(id: number) {
  const feed = getFeed(id);
  if (!feed) throw new Error("Feed not found");
  deleteFeed(id);
  schedule(id); // stops its timer
  console.log(`[${time()}] Removed feed "${feed.name}"`);
}
