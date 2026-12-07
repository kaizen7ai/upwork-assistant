import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { db, getFeed, listFeeds } from "./db.ts";
import { addFeed, credits, editFeed, removeFeed } from "./collector.ts";
import { hasToken, listFilters } from "./vollna.ts";
import { MAX_RESUME_BYTES, resumeText } from "./resume-file.ts";
import { COUNTRIES, TIMEZONES, US_STATES, countryCode } from "./geo.ts";
import { checkRules } from "./rules.ts";
import { latestProposals, updateProposal, writeProposal } from "./proposals.ts";
import { addMessage, deleteMessage, listMessages, markSeen, markSeenMany, setState, updateMessage, writeReply } from "./pipeline.ts";
import { rescoreJob, scorable, scoresFor, scoringStatus, setEnabled } from "./scorer.ts";
import { estimateJob } from "./estimate.ts";
import { DURATIONS, getSubmission, saveSubmission } from "./submissions.ts";
import { suggestMilestones } from "./milestones.ts";
import { askAssistant, askMode, clearAssistant, listAssistant } from "./assistant.ts";
import { addDoc, asScope, deleteDoc, getDocFile, getOutputFile, listDocs, MAX_DOC_BYTES } from "./job-files.ts";
import { findChatId, notificationsAfter, notifySettings, saveNotifySettings, testTelegram } from "./notify.ts";
import { stats } from "./stats.ts";
import type { Project } from "./vollna.ts";
import { allProfilesFull, addItem, createProfile, deleteItem, deleteProfile, getProfile, listProfiles, updateItem, updateProfile } from "./profiles.ts";

const pages: Record<string, [file: string, type: string]> = {
  "/": [path.join(import.meta.dirname, "page.html"), "text/html; charset=utf-8"],
  "/feeds": [path.join(import.meta.dirname, "feeds.html"), "text/html; charset=utf-8"],
  "/profiles": [path.join(import.meta.dirname, "profiles.html"), "text/html; charset=utf-8"],
  "/integrations": [path.join(import.meta.dirname, "integrations.html"), "text/html; charset=utf-8"],
  "/stats": [path.join(import.meta.dirname, "stats.html"), "text/html; charset=utf-8"],
  "/style.css": [path.join(import.meta.dirname, "style.css"), "text/css; charset=utf-8"],
  "/ui.js": [path.join(import.meta.dirname, "ui.js"), "text/javascript; charset=utf-8"],
};

const JOBS_SQL = `
  SELECT j.id, j.feed_id, COALESCE(f.name, j.feed) AS feed, j.url, j.title, j.description, j.published_at, j.collected_at,
         j.budget_type, j.fixed_amount, j.hourly_min, j.hourly_max, j.experience_level, j.duration, j.engagement,
         j.connects, j.featured, j.skills, j.categories, j.client,
         json_extract(j.raw, '$.clientHireRate') AS client_hire_rate, -- sometimes set when clientDetails.hireRate isn't
         json_extract(j.raw, '$.preferredQualifications') AS prefs, json_extract(j.raw, '$.usOnly') AS us_only, json_extract(j.raw, '$.clientQuestions') AS questions, json_extract(j.raw, '$.ukOnly') AS uk_only,
         s.seen_at, s.applied_at, s.profile_id AS applied_profile_id, s.viewed_at, s.interview_at, s.declined_at, s.declined_reason, s.saved_at,
         (SELECT MAX(m.created_at) FROM messages m WHERE m.job_id = j.id AND m.sent = 1) AS last_message_at,
         (SELECT m.role || ':' || m.text FROM messages m WHERE m.job_id = j.id AND m.sent = 1 ORDER BY m.id DESC LIMIT 1) AS last_message,
         (SELECT COUNT(*) FROM messages m WHERE m.job_id = j.id AND m.sent = 0) AS has_draft,
         (SELECT COUNT(*) FROM proposals p WHERE p.job_id = j.id) AS proposal_n,
         json_extract(j.raw, '$.jobAttachmentsCount') AS attachments,
         (SELECT COUNT(*) FROM assistant_messages a WHERE a.job_id = j.id AND a.mode = 'job') AS ask_n,
         (SELECT COUNT(*) FROM assistant_messages a WHERE a.job_id = j.id AND a.mode = 'interview') AS ask_iv_n,
         e.posted_budget AS est_posted_budget, e.posted_timeline AS est_posted_timeline, e.budget_verdict AS est_budget_verdict,
         e.timeline_verdict AS est_timeline_verdict, e.est_budget, e.est_timeline, e.summary AS est_summary, e.created_at AS est_at,
         sub.pay_type AS bid_type, sub.hourly_rate AS bid_rate, sub.total AS bid_total, sub.updated_at AS bid_at
  FROM jobs j LEFT JOIN feeds f ON f.id = j.feed_id LEFT JOIN job_state s ON s.job_id = j.id LEFT JOIN job_estimates e ON e.job_id = j.id
       LEFT JOIN submissions sub ON sub.job_id = j.id`;

// A job any current profile scored 3, 4 or 5 (filled automatically by scoring; can't be added or removed by hand).
const BEST = `EXISTS (SELECT 1 FROM job_scores sc, json_each(sc.scores) e
  WHERE sc.job_id = j.id AND e.value >= 3 AND CAST(e.key AS INTEGER) IN (SELECT id FROM profiles))`;

// Tabs: all jobs (newest 200), best matches, jobs you saved, every job you applied to, and jobs where the client wrote back.
// Each tab: its filter, its default order ("Newest"), and a row limit.
const TABS: Record<string, { where: string; order: string; limit?: number }> = {
  all: { where: "", order: "j.id DESC", limit: 200 },
  best: { where: `AND ${BEST}`, order: "j.id DESC" },
  saved: { where: "AND s.saved_at IS NOT NULL", order: "s.saved_at DESC, j.id DESC" },
  applied: { where: "AND s.applied_at IS NOT NULL", order: "s.applied_at DESC, j.id DESC" },
  interviews: { where: "AND s.interview_at IS NOT NULL", order: "COALESCE(last_message_at, s.interview_at) DESC" },
};
// Table sort options (other than the tab's own "Newest"). Jobs without the value go last.
const POSTED = "COALESCE(julianday(j.published_at), julianday(j.collected_at))";
const SORTS: Record<string, string> = {
  earliest: `${POSTED} ASC, j.id ASC`,
  rate: "j.budget_type = 'hourly' DESC, COALESCE(j.hourly_max, j.hourly_min) IS NULL, COALESCE(j.hourly_max, j.hourly_min) DESC, j.hourly_min DESC, j.id DESC",
  budget: "j.budget_type = 'fixed' DESC, j.fixed_amount IS NULL, j.fixed_amount DESC, j.id DESC",
};

type JobRow = Record<string, unknown> & { id: number; prefs: string | null; us_only: number | null; uk_only: number | null };

/** For each job: every profile's rule check (no AI) and saved AI score, and which profiles are the best match. */
function withMatches(rows: JobRow[]) {
  const profiles = allProfilesFull();
  const saved = scoresFor(rows.map((r) => r.id));
  const jobs = rows.map(({ prefs, us_only, uk_only, ...j }) => {
    const job = { preferredQualifications: prefs ? JSON.parse(prefs) : {}, usOnly: !!us_only, ukOnly: !!uk_only, clientDetails: j.client } as unknown as Project;
    const s = saved.get(j.id);
    const matches = profiles.map((p) => ({ id: p.id, ...checkRules(job, p), score: s?.scores[p.id] ?? null, reason: s?.reasons[p.id] ?? null, best: false }));
    // Best match: highest score among profiles that meet every client preference, and only if it's at least 3 of 5.
    const eligible = matches.filter((m) => !m.misses.length && m.score != null);
    const top = Math.max(0, ...eligible.map((m) => m.score!));
    if (top >= 3) for (const m of eligible) if (m.score === top) m.best = true;
    const country = (j.client as { country?: string } | undefined)?.country;
    return { ...j, matches, scored: !!s, score_error: s?.error ?? null, calls: s?.calls ?? null, country_code: countryCode(country) };
  });
  const list = profiles.map((p) => ({
    id: p.id, name: p.name, avatar: p.avatar, scorable: scorable(p), has_portfolio: p.items.some((i) => i.kind === "portfolio"),
    proposal_prompts: p.items.filter((i) => i.kind === "proposal_prompt").map((i) => ({ id: i.id, title: i.title })),
    message_prompts: p.items.filter((i) => i.kind === "message_prompt").map((i) => ({ id: i.id, title: i.title })),
  }));
  return { jobs, profiles: list };
}
// The feed filter is "? = 0 OR j.feed_id = ?"; each tab's own filter (in TABS) starts with AND.
// Table filters: only unopened jobs (rows you have open stay, so they don't vanish as you read them),
// and a search where every word must appear in the title, description, skills, categories, client country or feed name.
const SEARCHED = "(j.title || ' ' || j.description || ' ' || j.skills || ' ' || j.categories || ' ' || COALESCE(json_extract(j.client, '$.country'), '') || ' ' || COALESCE(f.name, j.feed))";
// Applied tab "Show": an application is archived once it's declined, active until then.
// Viewed includes interviews (a client who messages you has seen your proposal).
const APPLIED_SHOW: Record<string, string> = {
  active: "s.declined_at IS NULL",
  archived: "s.declined_at IS NOT NULL",
  viewed: "(s.viewed_at IS NOT NULL OR s.interview_at IS NOT NULL)",
  interview: "s.interview_at IS NOT NULL",
};
function listJobs(tab: string, feed: number, f: { unseen: boolean; keep: number[]; q: string; sort: string; show: string }) {
  const words = f.q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const where = [
    "(? = 0 OR j.feed_id = ?)",
    tab === "applied" ? (APPLIED_SHOW[f.show] ?? null) : null,
    f.unseen ? "(s.seen_at IS NULL OR j.id IN (SELECT value FROM json_each(?)))" : null,
    ...words.map(() => `lower(${SEARCHED}) LIKE ? ESCAPE '\\'`),
  ].filter(Boolean).join(" AND ");
  const params: (string | number)[] = [feed, feed];
  if (f.unseen) params.push(JSON.stringify(f.keep));
  for (const w of words) params.push(`%${w.replace(/[\\%_]/g, (c) => "\\" + c)}%`);
  const t = TABS[tab];
  const order = (tab !== "interviews" && SORTS[f.sort]) || t.order;
  return db.prepare(`${JOBS_SQL} WHERE ${where} ${t.where} ORDER BY ${order}${t.limit ? ` LIMIT ${t.limit}` : ""}`).all(...params);
}
const getJobRaw = db.prepare("SELECT raw FROM jobs WHERE id = ?");
const countTabs = db.prepare(`
  SELECT COUNT(*) AS all_n,
         SUM(${BEST}) AS best_n,
         SUM(s.seen_at IS NULL AND ${BEST}) AS best_unseen_n,
         COUNT(s.saved_at) AS saved_n,
         COUNT(s.applied_at) AS applied_n,
         COUNT(s.interview_at) AS interviews_n,
         COUNT(*) - COUNT(s.seen_at) AS unseen_n
  FROM jobs j LEFT JOIN job_state s ON s.job_id = j.id WHERE (? = 0 OR j.feed_id = ?)`);

type FeedBody = { name?: string; filterId?: number; intervalSec?: number; enabled?: boolean };

function json(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function readBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return (body ? JSON.parse(body) : {}) as T;
}

async function readRaw(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new Error(`File is too large (max ${max / 1024 / 1024} MB)`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function startWeb(port: number) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const route = `${req.method} ${url.pathname}`;
    const feedId = Number(url.pathname.match(/^\/api\/feeds\/(\d+)$/)?.[1]);
    const jobId = Number(url.pathname.match(/^\/api\/jobs\/(\d+)$/)?.[1]);
    const profileId = Number(url.pathname.match(/^\/api\/profiles\/(\d+)$/)?.[1]);
    const itemsOf = Number(url.pathname.match(/^\/api\/profiles\/(\d+)\/items$/)?.[1]);
    const itemId = Number(url.pathname.match(/^\/api\/items\/(\d+)$/)?.[1]);
    const proposalsOf = Number(url.pathname.match(/^\/api\/jobs\/(\d+)\/proposals$/)?.[1]);
    const proposalId = Number(url.pathname.match(/^\/api\/proposals\/(\d+)$/)?.[1]);
    try {
      // ---------- proposals ----------
      if (proposalsOf && req.method === "GET") return json(res, 200, { proposals: latestProposals(proposalsOf) });
      if (proposalsOf && req.method === "POST") return json(res, 201, { proposal: await writeProposal(proposalsOf, await readBody(req)) });
      if (proposalId && req.method === "PATCH") return json(res, 200, { proposal: updateProposal(proposalId, (await readBody(req)).text) });

      // ---------- job stage (opened / applied / viewed / interview) and client chat ----------
      if (route === "POST /api/jobs/seen") return json(res, 200, { changed: markSeenMany(await readBody(req)) });
      const jobAction = url.pathname.match(/^\/api\/jobs\/(\d+)\/(seen|state|messages|reply|rescore|estimate|submission|milestones|ask|docs)$/);
      if (jobAction) {
        const id = Number(jobAction[1]);
        const what = `${req.method} ${jobAction[2]}`;
        // Files for Claude: the file is the raw request body, its name in ?name=, ?scope= "job" (every feature reads it) or the one feature it was attached in.
        if (what === "GET docs") return json(res, 200, { docs: listDocs(id) });
        if (what === "POST docs") return json(res, 201, { doc: await addDoc(id, url.searchParams.get("name") ?? "", await readRaw(req, MAX_DOC_BYTES), asScope(url.searchParams.get("scope"))) });
        if (what === "GET submission") return json(res, 200, { submission: getSubmission(id), durations: DURATIONS });
        const mode = askMode(url.searchParams.get("mode")); // ?mode=interview = the Interviews tab chat
        if (what === "GET ask") return json(res, 200, { messages: listAssistant(id, mode) });
        if (what === "POST ask") return json(res, 200, { messages: await askAssistant(id, await readBody(req), mode) });
        if (what === "DELETE ask") { clearAssistant(id, mode); return json(res, 200, { ok: true }); }
        if (what === "POST milestones") return json(res, 200, { milestones: await suggestMilestones(id, await readBody(req)) });
        if (what === "PUT submission") return json(res, 200, { submission: saveSubmission(id, await readBody(req)) });
        if (what === "POST rescore") { await rescoreJob(id); return json(res, 200, { ok: true }); }
        if (what === "POST estimate") return json(res, 200, { estimate: await estimateJob(id, await readBody(req)) });
        if (what === "POST seen") { markSeen(id); return json(res, 200, { ok: true }); }
        if (what === "PATCH state") return json(res, 200, { state: setState(id, await readBody(req)) });
        if (what === "GET messages") return json(res, 200, listMessages(id));
        if (what === "POST messages") return json(res, 201, { message: addMessage(id, await readBody(req)) });
        if (what === "POST reply") return json(res, 201, { draft: await writeReply(id, await readBody(req)) });
      }
      const docId = Number(url.pathname.match(/^\/api\/docs\/(\d+)$/)?.[1]);
      if (docId && req.method === "DELETE") { deleteDoc(docId); return json(res, 200, { ok: true }); }
      // A file you attached (opened in the browser), or one Claude made (?download=1 saves it).
      const outId = Number(url.pathname.match(/^\/api\/outfiles\/(\d+)$/)?.[1]);
      if ((docId || outId) && req.method === "GET") {
        const f = docId ? getDocFile(docId) : getOutputFile(outId);
        if (!f) return json(res, 404, { error: "File not found" });
        // Only types that are safe to show inline open in the tab; anything else (HTML, SVG…) downloads.
        const inline = !url.searchParams.has("download") && /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain|text\/markdown|text\/csv|application\/json)$/.test(f.media_type);
        res.writeHead(200, {
          "Content-Type": f.media_type.startsWith("text/") ? `${f.media_type}; charset=utf-8` : f.media_type,
          "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox",
        });
        return void res.end(Buffer.from(f.data));
      }
      const messageId = Number(url.pathname.match(/^\/api\/messages\/(\d+)$/)?.[1]);
      if (messageId && req.method === "PATCH") return json(res, 200, { message: updateMessage(messageId, await readBody(req)) });
      if (messageId && req.method === "DELETE") { deleteMessage(messageId); return json(res, 200, { ok: true }); }

      // ---------- profiles ----------
      if (route === "GET /api/profiles") return json(res, 200, { profiles: listProfiles() });
      if (route === "POST /api/profiles") return json(res, 201, { profile: createProfile(await readBody(req)) });
      if (profileId && req.method === "GET") return json(res, 200, getProfile(profileId));
      if (profileId && req.method === "PATCH") return json(res, 200, { profile: updateProfile(profileId, await readBody(req)) });
      if (profileId && req.method === "DELETE") { deleteProfile(profileId); return json(res, 200, { ok: true }); }
      if (itemsOf && req.method === "POST") return json(res, 201, { item: addItem(itemsOf, await readBody(req)) });
      if (itemId && req.method === "PATCH") return json(res, 200, { item: updateItem(itemId, await readBody(req)) });
      if (itemId && req.method === "DELETE") { deleteItem(itemId); return json(res, 200, { ok: true }); }
      // Resume upload: the file is the raw request body, its name in ?name=. Returns the extracted text (nothing is stored).
      if (route === "POST /api/resume/extract") {
        const data = await readRaw(req, MAX_RESUME_BYTES);
        return json(res, 200, { text: await resumeText(url.searchParams.get("name") ?? "", data) });
      }

      // Everything Vollna returned for one job (client history, questions, requirements…), for the details panel.
      if (jobId && req.method === "GET") {
        const row = getJobRaw.get(jobId) as { raw: string } | undefined;
        if (!row) return json(res, 404, { error: "Job not found" });
        return json(res, 200, { project: JSON.parse(row.raw) });
      }
      if (route === "GET /api/jobs") {
        const feed = Number(url.searchParams.get("feed")) || 0;
        const tab = TABS[url.searchParams.get("tab") ?? ""] ? url.searchParams.get("tab")! : "all";
        const rows = listJobs(tab, feed, {
          unseen: url.searchParams.get("unseen") === "1",
          keep: (url.searchParams.get("keep") ?? "").split(",").map(Number).filter((n) => n > 0),
          q: (url.searchParams.get("q") ?? "").slice(0, 200),
          sort: url.searchParams.get("sort") ?? "",
          show: url.searchParams.get("show") ?? "",
        });
        const c = countTabs.get(feed, feed) as { all_n: number; best_n: number | null; best_unseen_n: number | null; saved_n: number; applied_n: number; interviews_n: number; unseen_n: number };
        const total = c.all_n;
        // All jobs and Best matched show how many are new (not opened yet); the other tabs show their totals.
        const counts = { all: c.unseen_n, best: c.best_unseen_n ?? 0, saved: c.saved_n, applied: c.applied_n, interviews: c.interviews_n, unseen: c.unseen_n };
        const parsed = (rows as JobRow[]).map((j) => ({
          ...j,
          skills: JSON.parse(String(j.skills)),
          categories: JSON.parse(String(j.categories)),
          client: JSON.parse(String(j.client)),
        }));
        const { jobs, profiles } = withMatches(parsed);
        return json(res, 200, { total, counts, tab, jobs, profiles, scoring: scoringStatus(), feed: feed ? (getFeed(feed) ?? null) : null });
      }
      // ---------- AI scoring on/off ----------
      if (route === "GET /api/scoring") return json(res, 200, scoringStatus());
      if (route === "POST /api/scoring") {
        const b = await readBody(req);
        setEnabled(!!b.enabled);
        return json(res, 200, scoringStatus());
      }
      if (route === "GET /api/stats") return json(res, 200, stats(Number(url.searchParams.get("days")) || 0, Number(url.searchParams.get("tz")) || 0));
      // ---------- integrations: notifications ----------
      if (route === "GET /api/notify") return json(res, 200, notifySettings());
      if (route === "PUT /api/notify") return json(res, 200, saveNotifySettings(await readBody(req)));
      if (route === "POST /api/notify/telegram/test") return json(res, 200, await testTelegram(await readBody(req)));
      if (route === "POST /api/notify/telegram/chat-id") return json(res, 200, await findChatId(await readBody(req)));
      if (route === "GET /api/notifications") return json(res, 200, notificationsAfter(Number(url.searchParams.get("after") ?? -1)));
      if (route === "GET /api/geo") return json(res, 200, { countries: COUNTRIES, states: US_STATES, timezones: TIMEZONES });
      if (route === "GET /api/feeds") return json(res, 200, { feeds: listFeeds(), hasToken: hasToken(), credits });
      if (route === "GET /api/vollna/filters") return json(res, 200, { filters: await listFilters() });
      if (route === "POST /api/feeds") return json(res, 201, { feed: await addFeed(await readBody<FeedBody>(req)) });
      if (feedId && req.method === "PATCH") return json(res, 200, { feed: await editFeed(feedId, await readBody<FeedBody>(req)) });
      if (feedId && req.method === "DELETE") {
        removeFeed(feedId);
        return json(res, 200, { ok: true });
      }
      // Flag images (from the flag-icons package), e.g. /flags/us.svg
      const flag = url.pathname.match(/^\/flags\/([a-z]{2})\.svg$/)?.[1];
      if (flag && req.method === "GET") {
        const file = path.join(import.meta.dirname, "..", "node_modules", "flag-icons", "flags", "4x3", `${flag}.svg`);
        if (!fs.existsSync(file)) return json(res, 404, { error: "No such flag" });
        res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=604800" });
        res.end(fs.readFileSync(file));
        return;
      }
      const page = req.method === "GET" ? pages[url.pathname] : undefined;
      if (page) {
        res.writeHead(200, { "Content-Type": page[1] });
        res.end(fs.readFileSync(page[0])); // read each time so edits show on reload
        return;
      }
      res.writeHead(404).end("Not found");
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
  });
  server.listen(port, () => console.log(`Web page: http://localhost:${port}`));
}
