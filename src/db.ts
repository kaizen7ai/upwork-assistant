import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { Project } from "./vollna.ts";

const dir = path.join(process.cwd(), "data");
fs.mkdirSync(dir, { recursive: true });

// app.db holds API-collected data. (The old RSS-era data/jobs.db is no longer used.)
export const db = new DatabaseSync(path.join(dir, "app.db"));

db.exec(`
  PRAGMA journal_mode = WAL;
  -- A feed is one Vollna filter, read through the API.
  CREATE TABLE IF NOT EXISTS feeds (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT NOT NULL,
    filter_id       INTEGER NOT NULL UNIQUE,
    interval_sec    INTEGER NOT NULL DEFAULT 60,
    enabled         INTEGER NOT NULL DEFAULT 1,
    last_checked_at TEXT,
    last_error      TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    feed_id          INTEGER,
    feed             TEXT NOT NULL,           -- feed name when collected (kept if the feed is removed)
    url              TEXT NOT NULL UNIQUE,    -- Upwork job URL; the same job from two feeds is stored once
    title            TEXT NOT NULL,
    description      TEXT NOT NULL,
    published_at     TEXT,
    budget_type      TEXT,                    -- hourly | fixed | null
    fixed_amount     REAL,
    hourly_min       REAL,
    hourly_max       REAL,
    experience_level TEXT,
    duration         TEXT,
    engagement       TEXT,
    connects         INTEGER,
    featured         INTEGER,
    skills           TEXT NOT NULL,           -- JSON array
    categories       TEXT NOT NULL,           -- JSON array
    client           TEXT NOT NULL,           -- JSON clientDetails
    raw              TEXT NOT NULL,           -- full API project, for columns added later
    collected_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ---------- feeds ----------

export type Feed = {
  id: number;
  name: string;
  filter_id: number;
  interval_sec: number;
  enabled: number;
  last_checked_at: string | null;
  last_error: string | null;
  created_at: string;
};

export const listFeeds = () =>
  db.prepare(`
    SELECT f.*, (SELECT COUNT(*) FROM jobs j WHERE j.feed_id = f.id) AS jobs
    FROM feeds f ORDER BY f.id
  `).all() as (Feed & { jobs: number })[];

export const getFeed = (id: number) => db.prepare("SELECT * FROM feeds WHERE id = ?").get(id) as Feed | undefined;

export const findFeedByFilter = (filterId: number) =>
  db.prepare("SELECT * FROM feeds WHERE filter_id = ?").get(filterId) as Feed | undefined;

export function createFeed(name: string, filterId: number, intervalSec: number): number {
  return Number(db.prepare("INSERT INTO feeds (name, filter_id, interval_sec) VALUES (?, ?, ?)").run(name, filterId, intervalSec).lastInsertRowid);
}

export function updateFeed(id: number, f: { name: string; filter_id: number; interval_sec: number; enabled: number }) {
  db.prepare("UPDATE feeds SET name = ?, filter_id = ?, interval_sec = ?, enabled = ? WHERE id = ?").run(f.name, f.filter_id, f.interval_sec, f.enabled, id);
}

/** Removes the feed. Jobs it collected stay. */
export const deleteFeed = (id: number) => db.prepare("DELETE FROM feeds WHERE id = ?").run(id);

export function markChecked(id: number, error: string | null) {
  db.prepare("UPDATE feeds SET last_checked_at = datetime('now'), last_error = ? WHERE id = ?").run(error, id);
}

// ---------- ignored jobs ----------
// Jobs skipped at collection (client spent nothing, payment not verified, no rate or budget). Only a small record
// for the Stats page; each job is counted once, though Vollna returns it on every check while it's new.
db.exec(`
  CREATE TABLE IF NOT EXISTS ignored_jobs (
    url          TEXT PRIMARY KEY,
    feed         TEXT,
    title        TEXT NOT NULL,
    categories   TEXT NOT NULL,          -- JSON array, e.g. ["Web, Mobile & Software Dev","Web Development"]
    published_at TEXT,
    ignored_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
const logIgnoredStmt = db.prepare("INSERT OR IGNORE INTO ignored_jobs (url, feed, title, categories, published_at) VALUES (?, ?, ?, ?, ?)");

/** Records a skipped job. Returns false if it was already recorded (or has no URL). */
export function logIgnored(feed: Feed, p: Project): boolean {
  if (!p.url) return false;
  return logIgnoredStmt.run(p.url, feed.name, p.title, JSON.stringify(p.categories ?? []), p.publishedAt).changes > 0;
}

// ---------- jobs ----------

const insert = db.prepare(`
  INSERT OR IGNORE INTO jobs (feed_id, feed, url, title, description, published_at, budget_type, fixed_amount, hourly_min, hourly_max,
    experience_level, duration, engagement, connects, featured, skills, categories, client, raw)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

/** Stores a job. Returns false if it was already collected (by any feed) or has no URL. */
export function saveJob(feed: Feed, p: Project): boolean {
  if (!p.url) return false;
  const b = p.budgetRaw;
  const r = insert.run(
    feed.id,
    feed.name,
    p.url,
    p.title,
    p.description ?? "",
    p.publishedAt,
    b && b.type !== "no" ? b.type : null,
    b?.fixedAmount ?? null,
    b?.hourlyMin ?? null,
    b?.hourlyMax ?? null,
    p.experienceLevel,
    p.durationLabel,
    p.engagementLabel,
    p.connectsPrice,
    p.isFeatured == null ? null : Number(p.isFeatured),
    JSON.stringify(p.skills ?? []),
    JSON.stringify(p.categories ?? []),
    JSON.stringify(p.clientDetails ?? {}),
    JSON.stringify(p),
  );
  return r.changes > 0;
}
