import { db } from "./db.ts";

// Stats page: everything the app knows, counted for a time range. The server builds the whole layout
// (tiles, then sections of bar lists, column charts and tables); the page only draws it.

type Bar = { label: string; value: number; display?: string; tip?: string };
type Block =
  | { type: "bars"; title: string; note?: string; items: Bar[] }
  | { type: "columns"; title: string; note?: string; items: Bar[] }
  | { type: "table"; title: string; note?: string; cols: string[]; rows: (string | number)[][] };
type Section = { title: string; desc?: string; blocks: Block[] };

type Row = {
  id: number; feed: string; published_at: string | null; collected_at: string;
  budget_type: string | null; fixed_amount: number | null; hourly_min: number | null; hourly_max: number | null;
  experience_level: string | null; duration: string | null; engagement: string | null; connects: number | null; featured: number | null;
  skills: string; categories: string; country: string | null; hire_rate: number | null; pay_verified: number | null;
  seen_at: string | null; applied_at: string | null; applied_profile: number | null; viewed_at: string | null; interview_at: string | null; declined_at: string | null; declined_reason: string | null; saved_at: string | null;
  scores: string | null; calls: number | null; score_error: string | null; score_model: string | null;
  bid_type: string | null; bid_rate: number | null; bid_total: number | null; bid_connects: number | null; bid_boost: number | null;
  budget_verdict: string | null; timeline_verdict: string | null;
};

const ROWS_SQL = `
  SELECT j.id, COALESCE(f.name, j.feed) AS feed, j.published_at, j.collected_at, j.budget_type, j.fixed_amount, j.hourly_min, j.hourly_max,
         j.experience_level, j.duration, j.engagement, j.connects, j.featured, j.skills, j.categories,
         json_extract(j.client, '$.country') AS country,
         COALESCE(json_extract(j.client, '$.hireRate'), json_extract(j.raw, '$.clientHireRate')) AS hire_rate,
         json_extract(j.client, '$.paymentMethodVerified') AS pay_verified,
         s.seen_at, s.applied_at, s.profile_id AS applied_profile, s.viewed_at, s.interview_at, s.declined_at, s.declined_reason, s.saved_at,
         sc.scores, sc.calls_per_week AS calls, sc.error AS score_error, sc.model AS score_model,
         sub.pay_type AS bid_type, sub.hourly_rate AS bid_rate, sub.total AS bid_total, sub.connects AS bid_connects, sub.boost AS bid_boost,
         e.budget_verdict, e.timeline_verdict
  FROM jobs j LEFT JOIN feeds f ON f.id = j.feed_id LEFT JOIN job_state s ON s.job_id = j.id
       LEFT JOIN job_scores sc ON sc.job_id = j.id LEFT JOIN submissions sub ON sub.job_id = j.id
       LEFT JOIN job_estimates e ON e.job_id = j.id`;

// SQLite "YYYY-MM-DD HH:MM:SS" is UTC; Vollna dates are ISO with an offset.
const ms = (s: string | null) => (s ? Date.parse(s.includes("T") ? s : s.replace(" ", "T") + "Z") : NaN);
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
const pctText = (a: number, b: number) => (b ? `${pct(a, b)}%` : "–");
const num = (n: number) => n.toLocaleString("en-US");
const money = (n: number) => "$" + Math.round(n).toLocaleString("en-US");
const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const a = [...xs].sort((x, y) => x - y), m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
function dur(minutes: number) {
  if (!Number.isFinite(minutes)) return "–";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes < 48 * 60) return `${(minutes / 60).toFixed(minutes < 600 ? 1 : 0).replace(/\.0$/, "")}h`;
  return `${Math.round(minutes / 1440)}d`;
}
/** Count by key, keeping the given order (other keys after, by count). */
function countBy<T>(xs: T[], key: (x: T) => string | null | undefined, order: string[] = []) {
  const m = new Map<string, number>(order.map((k) => [k, 0]));
  for (const x of xs) { const k = key(x); if (k != null) m.set(k, (m.get(k) ?? 0) + 1); }
  const fixed = order.map((k) => [k, m.get(k)!] as const);
  const rest = [...m].filter(([k]) => !order.includes(k)).sort((a, b) => b[1] - a[1]);
  return [...fixed, ...rest];
}
const bars = (pairs: (readonly [string, number])[], total: number, tip?: (label: string, n: number) => string): Bar[] =>
  pairs.map(([label, value]) => ({ label, value, display: `${num(value)} · ${pctText(value, total)}`, tip: tip?.(label, value) }));
function bucket(v: number | null, edges: number[], labels: string[]) {
  if (v == null || !Number.isFinite(v)) return null;
  const i = edges.findIndex((e) => v < e);
  return labels[i === -1 ? labels.length - 1 : i];
}

export function stats(days: number, tzOffsetMin: number) {
  const now = Date.now();
  const from = days > 0 ? now - days * 86_400_000 : 0;
  const all = db.prepare(ROWS_SQL).all() as Row[];
  const names = new Map((db.prepare("SELECT id, name FROM profiles ORDER BY id").all() as { id: number; name: string }[]).map((p) => [p.id, p.name]));
  const inRange = (s: string | null) => { const t = ms(s); return Number.isFinite(t) && t >= from; };

  const jobs = all.filter((r) => inRange(r.collected_at));             // collected in the range
  const apps = all.filter((r) => r.applied_at && inRange(r.applied_at)); // applied in the range (whenever collected)
  const scoresOf = (r: Row) => (r.scores && !r.score_error ? (JSON.parse(r.scores) as Record<string, number>) : null);
  const best = (r: Row) => { const s = scoresOf(r); if (!s) return null; const v = Object.entries(s).filter(([id]) => names.has(Number(id))).map(([, n]) => n); return v.length ? Math.max(...v) : null; };
  const scored = jobs.filter((r) => best(r) != null);
  const good = scored.filter((r) => best(r)! >= 3);
  const local = (t: number) => new Date(t + tzOffsetMin * 60_000); // read with getUTC* = the viewer's local time

  // ---------- tiles ----------
  const spanDays = days > 0 ? days : Math.max(1, (now - Math.min(...jobs.map((r) => ms(r.collected_at)), now)) / 86_400_000);
  const viewed = apps.filter((r) => r.viewed_at || r.interview_at);
  const interviews = apps.filter((r) => r.interview_at);
  const declined = apps.filter((r) => r.declined_at);
  const bidMin = apps.map((r) => (ms(r.applied_at) - ms(r.published_at)) / 60_000).filter((m) => Number.isFinite(m) && m >= 0);
  const connectsOf = (r: Row) => (r.bid_connects ?? r.connects ?? 0) + (r.bid_boost ?? 0);
  const connects = apps.reduce((s, r) => s + connectsOf(r), 0);
  const proposalsN = (db.prepare("SELECT created_at FROM proposals").all() as { created_at: string }[]).filter((p) => inRange(p.created_at)).length;

  const tiles = [
    { label: "Jobs collected", value: num(jobs.length), sub: `~${(jobs.length / spanDays).toFixed(1).replace(/\.0$/, "")} a day` },
    { label: "Best matched (3+)", value: num(good.length), sub: `${pctText(good.length, scored.length)} of scored jobs` },
    { label: "Applied", value: num(apps.length), sub: `${num(new Set(apps.map((r) => r.applied_profile)).size)} profile(s) used` },
    { label: "Client viewed", value: num(viewed.length), sub: `${pctText(viewed.length, apps.length)} of applications` },
    { label: "Interviews", value: num(interviews.length), sub: `${pctText(interviews.length, apps.length)} of applications` },
    { label: "Declined", value: num(declined.length), sub: `${pctText(declined.length, apps.length)} of applications`,
      tip: "Applications you marked as declined by the client" },
    { label: "Connects spent", value: num(connects), sub: apps.length ? `~${Math.round(connects / apps.length)} per application` : "–",
      tip: "Connects you logged in the Submit proposal pop-up (plus boost), or the job's required Connects when you only marked it as applied" },
    { label: "Time to bid (median)", value: dur(median(bidMin)), sub: bidMin.length ? `fastest ${dur(Math.min(...bidMin))}` : "–",
      tip: "From the job's posting time to when you logged the application in this app" },
    { label: "Proposals written", value: num(proposalsN), sub: "by Claude" },
  ];

  const sections: Section[] = [];

  // ---------- activity ----------
  const byWeek = (days === 0 ? spanDays : days) > 90;
  const dayKey = (t: number) => {
    const d = local(t);
    if (byWeek) d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // Monday of that week
    return d.toISOString().slice(0, 10);
  };
  const keys: string[] = [];
  for (let t = Math.max(from, now - spanDays * 86_400_000); t <= now; t += byWeek ? 7 * 86_400_000 : 86_400_000) {
    const k = dayKey(t); if (!keys.includes(k)) keys.push(k);
  }
  if (!keys.includes(dayKey(now))) keys.push(dayKey(now));
  const per = (rows: Row[], field: (r: Row) => string | null) => {
    const m = new Map(keys.map((k) => [k, 0]));
    for (const r of rows) { const k = dayKey(ms(field(r))); if (m.has(k)) m.set(k, m.get(k)! + 1); }
    return m;
  };
  const jobsPer = per(jobs, (r) => r.collected_at), goodPer = per(good, (r) => r.collected_at), appsPer = per(apps, (r) => r.applied_at);
  const label = (k: string) => new Date(k + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  sections.push({
    title: "Activity", desc: byWeek ? "Per week (weeks start on Monday)" : "Per day, in your local time",
    blocks: [
      { type: "columns", title: "Jobs collected", items: keys.map((k) => ({ label: label(k), value: jobsPer.get(k)!, tip: `${byWeek ? "Week of " : ""}${label(k)}\n${jobsPer.get(k)} jobs collected\n${goodPer.get(k)} best matched (3+)` })) },
      { type: "columns", title: "Applications", items: keys.map((k) => ({ label: label(k), value: appsPer.get(k)!, tip: `${byWeek ? "Week of " : ""}${label(k)}\n${appsPer.get(k)} applied` })) },
    ],
  });

  // ---------- funnel ----------
  const opened = jobs.filter((r) => r.seen_at), jApplied = jobs.filter((r) => r.applied_at);
  const jViewed = jApplied.filter((r) => r.viewed_at || r.interview_at), jInterview = jApplied.filter((r) => r.interview_at);
  // Each step is part of the one before it.
  const steps: [string, number][] = [["Collected", jobs.length], ["Opened", opened.length],
    ["Applied", jApplied.length], ["Client viewed", jViewed.length], ["Interview", jInterview.length]];
  sections.push({
    title: "Funnel", desc: "What happened to the jobs collected in this period",
    blocks: [{ type: "bars", title: "From collected to interview", items: steps.map(([l, v], i) => ({
      label: l, value: v, display: i ? `${num(v)} · ${pctText(v, steps[i - 1][1])} of previous` : num(v),
      tip: `${l}: ${num(v)}\n${pctText(v, jobs.length)} of all collected`,
    })) },
    ...(declined.length ? [{ type: "bars" as const, title: "Why applications were declined", note: `${num(declined.length)} declined · ${num(apps.length - declined.length)} still active`,
      items: bars(countBy(declined, (r) => r.declined_reason || "No reason given"), declined.length) }] : [])],
  });

  // ---------- match quality ----------
  const bestCounts = countBy(jobs, (r) => { const b = best(r); return b == null ? (r.score_error ? "Couldn't score" : "Not scored yet") : `${b} of 5`; },
    ["5 of 5", "4 of 5", "3 of 5", "2 of 5", "1 of 5", "Not scored yet", "Couldn't score"]).filter(([, n]) => n);
  const callB = countBy(scored.filter((r) => r.calls != null && r.calls >= 0), (r) => bucket(r.calls, [1, 2, 4, 6, 11], ["0", "1", "2–3", "4–5", "6–10", "11+"]), ["0", "1", "2–3", "4–5", "6–10", "11+"]);
  const callTotal = callB.reduce((s, [, n]) => s + n, 0);
  const profRows = [...names].map(([id, name]) => {
    const mine = jobs.map((r) => scoresOf(r)?.[id]).filter((v): v is number => v != null);
    const ap = apps.filter((r) => r.applied_profile === id);
    const vw = ap.filter((r) => r.viewed_at || r.interview_at).length, iv = ap.filter((r) => r.interview_at).length, dc = ap.filter((r) => r.declined_at).length;
    return [name, num(mine.length), mine.length ? (mine.reduce((a, b) => a + b, 0) / mine.length).toFixed(1) : "–",
      num(mine.filter((v) => v >= 3).length), num(mine.filter((v) => v === 5).length), num(ap.length), `${num(vw)} · ${pctText(vw, ap.length)}`, `${num(iv)} · ${pctText(iv, ap.length)}`, `${num(dc)} · ${pctText(dc, ap.length)}`];
  });
  sections.push({
    title: "Match quality", desc: "Claude's scores for the jobs collected in this period",
    blocks: [
      { type: "bars", title: "Best score per job", note: "The highest score any profile got", items: bars(bestCounts, jobs.length) },
      { type: "bars", title: "Expected calls per week", note: callTotal < scored.length ? `${num(callTotal)} of ${num(scored.length)} scored jobs have it so far` : undefined,
        items: callB.map(([l, v]) => ({ label: `${l} call${l === "1" ? "" : "s"}`, value: v, display: `${num(v)} · ${pctText(v, callTotal)}`, tip: l === "6–10" || l === "11+" ? "More than 5 a week: 1 point off every score" : undefined })) },
      { type: "table", title: "By profile", cols: ["Profile", "Scored", "Avg score", "3+", "5 of 5", "Applied", "Viewed", "Interviews", "Declined"], rows: profRows },
    ],
  });

  // ---------- speed ----------
  const SPEED = ["< 15 min", "15–60 min", "1–3 h", "3–12 h", "12–24 h", "1 day +"];
  const speedOf = (r: Row) => bucket((ms(r.applied_at) - ms(r.published_at)) / 60_000, [15, 60, 180, 720, 1440], SPEED);
  const speedRows = SPEED.map((b) => {
    const xs = apps.filter((r) => speedOf(r) === b);
    const vw = xs.filter((r) => r.viewed_at || r.interview_at).length, iv = xs.filter((r) => r.interview_at).length, dc = xs.filter((r) => r.declined_at).length;
    return { b, n: xs.length, vw, iv, dc };
  });
  const hours = Array.from({ length: 24 }, () => 0), wdays = Array.from({ length: 7 }, () => 0);
  for (const r of jobs) { const t = ms(r.published_at); if (!Number.isFinite(t)) continue; const d = local(t); hours[d.getUTCHours()]++; wdays[(d.getUTCDay() + 6) % 7]++; }
  const WD = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const h12 = (h: number) => `${h % 12 || 12}${h < 12 ? "am" : "pm"}`;
  sections.push({
    title: "Timing", desc: "When jobs are posted (your local time) and how fast you bid",
    blocks: [
      { type: "columns", title: "Jobs by hour posted", items: hours.map((v, h) => ({ label: h % 3 ? "" : h12(h), value: v, tip: `${h12(h)}–${h12((h + 1) % 24)}\n${v} jobs posted` })) },
      { type: "columns", title: "Jobs by weekday posted", items: wdays.map((v, i) => ({ label: WD[i], value: v, tip: `${WD[i]}\n${v} jobs posted` })) },
      { type: "bars", title: "Time to bid", note: "From posting to logging the application", items: speedRows.map((x) => ({
        label: x.b, value: x.n, display: `${num(x.n)} · ${pctText(x.n, apps.length)}`, tip: `${x.n} applications\n${pctText(x.vw, x.n)} viewed · ${pctText(x.iv, x.n)} interviews` })) },
      { type: "table", title: "Response by time to bid", cols: ["Time to bid", "Applied", "Viewed", "Interviews", "Declined"],
        rows: speedRows.map((x) => [x.b, num(x.n), `${num(x.vw)} · ${pctText(x.vw, x.n)}`, `${num(x.iv)} · ${pctText(x.iv, x.n)}`, `${num(x.dc)} · ${pctText(x.dc, x.n)}`]) },
    ],
  });

  // ---------- jobs posted ----------
  const tally = (key: (r: Row) => string | null | undefined, order: string[] = [], rows = jobs) => bars(countBy(rows, key, order).filter(([, n]) => n), rows.length);
  const top = (field: "skills" | "categories", n: number) => {
    const m = new Map<string, number>();
    for (const r of jobs) for (const s of JSON.parse(r[field] || "[]") as string[]) m.set(s, (m.get(s) ?? 0) + 1);
    return bars([...m].sort((a, b) => b[1] - a[1]).slice(0, n), jobs.length);
  };
  const hourly = jobs.filter((r) => r.budget_type === "hourly"), fixed = jobs.filter((r) => r.budget_type === "fixed");
  const RATE = ["< $20", "$20–40", "$40–60", "$60–80", "$80–100", "$100+"];
  const FIX = ["< $500", "$500–1k", "$1k–3k", "$3k–5k", "$5k–10k", "$10k+"];
  sections.push({
    title: "Jobs posted", desc: "What the jobs collected in this period look like",
    blocks: [
      { type: "bars", title: "Budget type", items: tally((r) => r.budget_type === "hourly" ? "Hourly" : r.budget_type === "fixed" ? "Fixed price" : "Not stated", ["Hourly", "Fixed price", "Not stated"]) },
      { type: "bars", title: "Hourly rate (top of range)", note: hourly.length ? `Median $${Math.round(median(hourly.map((r) => r.hourly_max ?? r.hourly_min ?? NaN).filter(Number.isFinite)))}/hr` : undefined,
        items: tally((r) => bucket(r.hourly_max ?? r.hourly_min, [20, 40, 60, 80, 100], RATE), RATE, hourly) },
      { type: "bars", title: "Fixed price", note: fixed.length ? `Median ${money(median(fixed.map((r) => r.fixed_amount ?? NaN).filter(Number.isFinite)))}` : undefined,
        items: tally((r) => bucket(r.fixed_amount, [500, 1000, 3000, 5000, 10000], FIX), FIX, fixed) },
      { type: "bars", title: "Experience level", items: tally((r) => r.experience_level ?? "Not stated", ["Entry level", "Intermediate", "Expert"]) },
      { type: "bars", title: "Project length", items: tally((r) => r.duration ?? "Not stated", ["Less than 1 month", "1 to 3 months", "3 to 6 months", "More than 6 months"]) },
      { type: "bars", title: "Workload", items: tally((r) => r.engagement ?? "Not stated", ["Less than 30 hrs/week", "More than 30 hrs/week"]) },
      { type: "bars", title: "Connects to apply", items: tally((r) => bucket(r.connects, [5, 9, 13, 17, 21], ["1–4", "5–8", "9–12", "13–16", "17–20", "21+"]) ?? "Not stated", ["1–4", "5–8", "9–12", "13–16", "17–20", "21+"]) },
      { type: "bars", title: "Featured", items: tally((r) => (r.featured ? "Featured" : "Not featured"), ["Featured", "Not featured"]) },
      { type: "bars", title: "Top skills", items: top("skills", 15) },
      { type: "bars", title: "Top categories", items: top("categories", 10) },
    ],
  });

  // ---------- ignored jobs ----------
  // Skipped at collection, so they're not in any count above. Counted by when they were skipped.
  const ignored = (db.prepare("SELECT categories, ignored_at FROM ignored_jobs").all() as { categories: string; ignored_at: string }[])
    .filter((r) => inRange(r.ignored_at));
  // Vollna gives [main category, subcategory].
  const catsOf = (r: { categories: string }) => { const [main, sub] = JSON.parse(r.categories || "[]") as string[]; return { main: main || "No category", sub: sub || "–" }; };
  const mainCounts = countBy(ignored, (r) => catsOf(r).main);
  const subCounts = countBy(ignored, (r) => { const c = catsOf(r); return `${c.main}\u0000${c.sub}`; });
  sections.push({
    title: "Ignored jobs", desc: "Skipped before Claude ever saw them: the client spent nothing, payment isn't verified, and there's no rate or budget",
    blocks: [
      { type: "bars", title: "By category",
        note: `${num(ignored.length)} ignored · ${pctText(ignored.length, ignored.length + jobs.length)} of all jobs found in this period`,
        items: bars(mainCounts, ignored.length, (main) => subCounts.filter(([k]) => k.startsWith(main + "\u0000")).map(([k, n]) => `${k.split("\u0000")[1]}: ${n}`).join("\n")) },
      { type: "table", title: "By subcategory", cols: ["Category", "Subcategory", "Jobs", "Share"],
        rows: subCounts.map(([k, n]) => { const [main, sub] = k.split("\u0000"); return [main, sub, num(n), pctText(n, ignored.length)]; }) },
    ],
  });

  // ---------- clients ----------
  const HIRE = ["0%", "1–49%", "50–69%", "70–89%", "90%+"];
  sections.push({
    title: "Clients", desc: "Who posted the jobs collected in this period",
    blocks: [
      { type: "bars", title: "Top countries", items: bars(countBy(jobs, (r) => r.country ?? "Unknown").slice(0, 12), jobs.length) },
      { type: "bars", title: "Hire rate", items: tally((r) => r.hire_rate == null ? "Unknown" : bucket(Math.round(r.hire_rate * 100), [1, 50, 70, 90], HIRE), [...HIRE, "Unknown"]) },
      { type: "bars", title: "Payment method", items: tally((r) => r.pay_verified == null ? "Unknown" : r.pay_verified ? "Verified" : "Not verified", ["Verified", "Not verified", "Unknown"]) },
    ],
  });

  // ---------- your bids ----------
  const logged = apps.filter((r) => r.bid_type);
  const hb = logged.filter((r) => r.bid_type === "hourly" && r.bid_rate != null), fb = logged.filter((r) => r.bid_type === "fixed" && r.bid_total != null);
  const vsPosted = hb.filter((r) => r.hourly_max != null).map((r) => r.bid_rate! - r.hourly_max!);
  sections.push({
    title: "Your bids", desc: `Applications in this period · ${num(logged.length)} of ${num(apps.length)} logged with full details in the Submit proposal pop-up`,
    blocks: [
      { type: "table", title: "Summary", cols: ["", "Value"], rows: [
        ["Hourly bids", num(hb.length)],
        ["Average hourly rate", hb.length ? `${money(hb.reduce((s, r) => s + r.bid_rate!, 0) / hb.length)}/hr` : "–"],
        ["Hourly bid vs. top of client's range (avg)", vsPosted.length ? `${vsPosted.reduce((a, b) => a + b, 0) / vsPosted.length >= 0 ? "+" : "−"}${money(Math.abs(vsPosted.reduce((a, b) => a + b, 0) / vsPosted.length))}/hr` : "–"],
        ["Fixed-price bids", num(fb.length)],
        ["Average fixed bid", fb.length ? money(fb.reduce((s, r) => s + r.bid_total!, 0) / fb.length) : "–"],
        ["Total value of fixed bids", fb.length ? money(fb.reduce((s, r) => s + r.bid_total!, 0)) : "–"],
        ["Boosted", `${num(logged.filter((r) => (r.bid_boost ?? 0) > 0).length)} · ${num(logged.reduce((s, r) => s + (r.bid_boost ?? 0), 0))} Connects`],
      ] },
      { type: "bars", title: "Hourly rate you bid", items: bars(countBy(hb, (r) => bucket(r.bid_rate, [20, 40, 60, 80, 100], RATE), RATE).filter(([, n]) => n), hb.length) },
      { type: "bars", title: "Applications by profile", items: bars(countBy(apps, (r) => names.get(r.applied_profile ?? -1) ?? "Removed profile").filter(([, n]) => n), apps.length,
        (l) => { const xs = apps.filter((r) => (names.get(r.applied_profile ?? -1) ?? "Removed profile") === l); return `${pctText(xs.filter((r) => r.viewed_at || r.interview_at).length, xs.length)} viewed · ${pctText(xs.filter((r) => r.interview_at).length, xs.length)} interviews`; }) },
      { type: "bars", title: "Response by best score", note: "Applications by the job's best score", items: ["5", "4", "3", "2", "1"].map((sc) => {
        const xs = apps.filter((r) => String(best(r)) === sc); const iv = xs.filter((r) => r.interview_at).length;
        return { label: `${sc} of 5`, value: xs.length, display: `${num(xs.length)} applied · ${pctText(iv, xs.length)} interviews`, tip: `${pctText(xs.filter((r) => r.viewed_at || r.interview_at).length, xs.length)} viewed` };
      }).filter((b) => b.value) },
    ],
  });

  // ---------- budget checks ----------
  const est = jobs.filter((r) => r.budget_verdict);
  if (est.length) sections.push({
    title: "Budget checks", desc: `Claude's estimates for ${num(est.length)} job(s) in this period`,
    blocks: [
      { type: "bars", title: "Budget", items: tally((r) => r.budget_verdict, ["enough", "tight", "not enough", "not stated"], est) },
      { type: "bars", title: "Timeline", items: tally((r) => r.timeline_verdict, ["enough", "tight", "not enough", "not stated"], est) },
    ],
  });

  // ---------- feeds ----------
  const feeds = [...new Set(jobs.map((r) => r.feed))];
  sections.push({
    title: "Feeds", desc: "Which Vollna filters bring the jobs you want",
    blocks: [{ type: "table", title: "By feed", cols: ["Feed", "Jobs", "Best matched (3+)", "Applied", "Interviews"], rows: feeds.map((f) => {
      const xs = jobs.filter((r) => r.feed === f), g = xs.filter((r) => (best(r) ?? 0) >= 3).length, a = xs.filter((r) => r.applied_at).length;
      return [f, num(xs.length), `${num(g)} · ${pctText(g, xs.length)}`, `${num(a)} · ${pctText(a, xs.length)}`, num(xs.filter((r) => r.interview_at).length)];
    }).sort((a, b) => Number(String(b[1]).replace(/,/g, "")) - Number(String(a[1]).replace(/,/g, ""))) }],
  });

  // ---------- Claude & notifications ----------
  const count = (sql: string) => (db.prepare(sql).all() as { t: string }[]).filter((x) => inRange(x.t)).length;
  const models = countBy(jobs.filter((r) => r.score_model), (r) => r.score_model);
  const notes = db.prepare("SELECT created_at AS t, telegram FROM notifications").all() as { t: string; telegram: string | null }[];
  const nIn = notes.filter((x) => inRange(x.t));
  sections.push({
    title: "Claude & notifications", desc: "Work done in this period",
    blocks: [{ type: "table", title: "Usage", cols: ["", "Count"], rows: [
      ...models.map(([m, n]) => [`Jobs scored with ${m}`, num(n)] as [string, string]),
      ["Jobs Claude couldn't score", num(jobs.filter((r) => r.score_error).length)],
      ["Proposals written", num(proposalsN)],
      ["Budget estimates", num(count("SELECT created_at AS t FROM job_estimates"))],
      ["Questions asked in Ask Claude", num(count("SELECT created_at AS t FROM assistant_messages WHERE role = 'user'"))],
      ["Client replies drafted", num(count("SELECT created_at AS t FROM messages WHERE role = 'me' AND model IS NOT NULL"))],
      ["Notifications", num(nIn.length)],
      ["Telegram messages sent", `${num(nIn.filter((x) => x.telegram === "sent").length)}${nIn.some((x) => x.telegram && x.telegram !== "sent") ? ` · ${num(nIn.filter((x) => x.telegram && x.telegram !== "sent").length)} failed` : ""}`],
    ] }],
  });

  return { days, generatedAt: new Date().toISOString(), tiles, sections };
}
