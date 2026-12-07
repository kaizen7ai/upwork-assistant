import { db } from "./db.ts";
import { COUNTRIES, TIMEZONES, US_STATES } from "./geo.ts";

// A profile is one Upwork profile: its overview and resume, plus a list of items
// (portfolio pieces / case studies, proposal prompts, message prompts).
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS profiles (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    title      TEXT NOT NULL DEFAULT '',   -- Upwork profile title (headline)
    overview   TEXT NOT NULL DEFAULT '',   -- Upwork profile overview
    resume     TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS profile_items (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,              -- portfolio | proposal_prompt | message_prompt
    title      TEXT NOT NULL,
    body       TEXT NOT NULL DEFAULT '',   -- case study text, or the prompt
    url        TEXT NOT NULL DEFAULT '',   -- portfolio link (optional)
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Columns added after the table first existed.
function addColumn(name: string, def: string) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('profiles') WHERE name = ?").get(name)) db.exec(`ALTER TABLE profiles ADD COLUMN ${name} ${def}`);
}
addColumn("match_guide", "TEXT NOT NULL DEFAULT ''"); // how jobs should be scored for this profile
// Facts checked against a job's client preferences (no AI).
addColumn("country", "TEXT NOT NULL DEFAULT ''");
addColumn("state", "TEXT NOT NULL DEFAULT ''");          // US state
addColumn("jss", "INTEGER");                              // Job Success Score %, null = not set / none yet
addColumn("talent_type", "TEXT NOT NULL DEFAULT ''");    // independent | agency
addColumn("badge", "TEXT NOT NULL DEFAULT ''");          // rising_talent | top_rated | top_rated_plus | expert_vetted
addColumn("english", "TEXT NOT NULL DEFAULT ''");        // Basic | Conversational | Fluent | Native or Bilingual
addColumn("languages", "TEXT NOT NULL DEFAULT ''");      // other languages, comma-separated
addColumn("avatar", "TEXT NOT NULL DEFAULT ''");         // image data: URL, or '' for initials
addColumn("timezone", "TEXT NOT NULL DEFAULT ''");       // UTC offset like "UTC+08:00", '' = not set

export const KINDS = ["portfolio", "proposal_prompt", "message_prompt"] as const;
type Kind = (typeof KINDS)[number];

export const TALENT_TYPES = ["independent", "agency"];
export const BADGES = ["rising_talent", "top_rated", "top_rated_plus", "expert_vetted"];
export const ENGLISH_LEVELS = ["Basic", "Conversational", "Fluent", "Native or Bilingual"];

export type Profile = {
  id: number; name: string; title: string; overview: string; resume: string; match_guide: string;
  country: string; state: string; jss: number | null; talent_type: string; badge: string; english: string; languages: string; avatar: string; timezone: string;
  created_at: string; updated_at: string;
};
export type Item = { id: number; profile_id: number; kind: Kind; title: string; body: string; url: string; created_at: string; updated_at: string };

const text = (v: unknown, label: string, required = false): string => {
  const s = typeof v === "string" ? v.trim() : "";
  if (required && !s) throw new Error(`${label} is required`);
  return s;
};

function checkUrl(v: unknown): string {
  const s = text(v, "Link");
  if (s && !/^https?:\/\/\S+$/i.test(s)) throw new Error("Link must start with http:// or https://");
  return s;
}

// ---------- profiles ----------

export const listProfiles = () =>
  db.prepare(`
    SELECT p.id, p.name, p.title, p.avatar, p.updated_at,
      (p.country <> '' OR p.jss IS NOT NULL OR p.talent_type <> '' OR p.english <> '' OR p.timezone <> '') AS has_quals,
      length(p.overview) > 0 AS has_overview, length(p.resume) > 0 AS has_resume, length(p.match_guide) > 0 AS has_guide,
      (SELECT COUNT(*) FROM profile_items i WHERE i.profile_id = p.id AND i.kind = 'portfolio') AS portfolio,
      (SELECT COUNT(*) FROM profile_items i WHERE i.profile_id = p.id AND i.kind = 'proposal_prompt') AS proposal_prompts,
      (SELECT COUNT(*) FROM profile_items i WHERE i.profile_id = p.id AND i.kind = 'message_prompt') AS message_prompts
    FROM profiles p ORDER BY p.id
  `).all();

function mustGet(id: number): Profile {
  const p = db.prepare("SELECT * FROM profiles WHERE id = ?").get(id) as Profile | undefined;
  if (!p) throw new Error("Profile not found");
  return p;
}

export function getProfile(id: number) {
  const profile = mustGet(id);
  const items = db.prepare("SELECT * FROM profile_items WHERE profile_id = ? ORDER BY id").all(id) as Item[];
  return { profile, items };
}

export function createProfile(b: { name?: unknown }) {
  const name = text(b.name, "Name", true);
  const id = Number(db.prepare("INSERT INTO profiles (name) VALUES (?)").run(name).lastInsertRowid);
  return mustGet(id);
}

function oneOf(v: unknown, allowed: string[], label: string): string {
  const s = text(v, label);
  if (s && !allowed.includes(s)) throw new Error(`Unknown ${label}: ${s}`);
  return s;
}

function checkJss(v: unknown): number | null {
  if (v === null || v === "" || v === undefined) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 100) throw new Error("Job Success Score must be a whole number from 0 to 100");
  return n;
}

function checkAvatar(v: unknown): string {
  const s = typeof v === "string" ? v : "";
  if (!s) return "";
  if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) throw new Error("Avatar must be a PNG, JPEG or WebP image");
  if (s.length > 400_000) throw new Error("Avatar image is too large");
  return s;
}

type Field = Exclude<keyof Profile, "id" | "created_at" | "updated_at">;
const CHECK: Record<Field, (v: unknown, p: Record<string, unknown>) => unknown> = {
  name: (v) => text(v, "Name", true),
  title: (v) => text(v, "Title"),
  overview: (v) => text(v, "Overview"),
  resume: (v) => text(v, "Resume"),
  match_guide: (v) => text(v, "Match score guide"),
  country: (v) => oneOf(v, COUNTRIES, "country"),
  state: (v, next) => (next.country === "United States" ? oneOf(v, US_STATES, "state") : ""),
  jss: (v) => checkJss(v),
  talent_type: (v) => oneOf(v, TALENT_TYPES, "talent type"),
  badge: (v) => oneOf(v, BADGES, "badge"),
  english: (v) => oneOf(v, ENGLISH_LEVELS, "English level"),
  languages: (v) => text(v, "Languages").split(",").map((s) => s.trim()).filter(Boolean).join(", "),
  avatar: (v) => checkAvatar(v),
  timezone: (v) => oneOf(v, TIMEZONES, "time zone"),
};
const FIELDS = Object.keys(CHECK) as Field[];

/** Updates only the fields that are sent. */
export function updateProfile(id: number, b: Partial<Record<Field, unknown>>) {
  const p = mustGet(id);
  const next: Record<string, unknown> = { ...p };
  for (const f of FIELDS) if (b[f] !== undefined) next[f] = b[f];
  for (const f of FIELDS) next[f] = CHECK[f](next[f], next); // state is cleared if the country isn't the US
  db.prepare(`UPDATE profiles SET ${FIELDS.map((f) => `${f} = ?`).join(", ")}, updated_at = datetime('now') WHERE id = ?`)
    .run(...FIELDS.map((f) => next[f] as string | number | null), id);
  return mustGet(id);
}

/** All profiles with their items, for scoring and rule checks. */
export function allProfilesFull() {
  const profiles = db.prepare("SELECT * FROM profiles ORDER BY id").all() as Profile[];
  const items = db.prepare("SELECT * FROM profile_items ORDER BY id").all() as Item[];
  return profiles.map((p) => ({ ...p, items: items.filter((i) => i.profile_id === p.id) }));
}

/** Removes the profile and all its portfolio items and prompts. */
export function deleteProfile(id: number) {
  mustGet(id);
  db.prepare("DELETE FROM profiles WHERE id = ?").run(id);
}

// ---------- items (portfolio, prompts) ----------

function mustGetItem(id: number): Item {
  const i = db.prepare("SELECT * FROM profile_items WHERE id = ?").get(id) as Item | undefined;
  if (!i) throw new Error("Item not found");
  return i;
}

const touch = (profileId: number) => db.prepare("UPDATE profiles SET updated_at = datetime('now') WHERE id = ?").run(profileId);

export function addItem(profileId: number, b: { kind?: unknown; title?: unknown; body?: unknown; url?: unknown }) {
  mustGet(profileId);
  if (!KINDS.includes(b.kind as Kind)) throw new Error("Unknown item kind");
  const kind = b.kind as Kind;
  const title = text(b.title, kind === "portfolio" ? "Title" : "Prompt name", true);
  const body = text(b.body, kind === "portfolio" ? "Description" : "Prompt", kind !== "portfolio");
  const url = kind === "portfolio" ? checkUrl(b.url) : "";
  const id = Number(db.prepare("INSERT INTO profile_items (profile_id, kind, title, body, url) VALUES (?, ?, ?, ?, ?)")
    .run(profileId, kind, title, body, url).lastInsertRowid);
  touch(profileId);
  return mustGetItem(id);
}

export function updateItem(id: number, b: { title?: unknown; body?: unknown; url?: unknown }) {
  const i = mustGetItem(id);
  const title = b.title !== undefined ? text(b.title, i.kind === "portfolio" ? "Title" : "Prompt name", true) : i.title;
  const body = b.body !== undefined ? text(b.body, i.kind === "portfolio" ? "Description" : "Prompt", i.kind !== "portfolio") : i.body;
  const url = i.kind === "portfolio" && b.url !== undefined ? checkUrl(b.url) : i.url;
  db.prepare("UPDATE profile_items SET title = ?, body = ?, url = ?, updated_at = datetime('now') WHERE id = ?").run(title, body, url, id);
  touch(i.profile_id);
  return mustGetItem(id);
}

export function deleteItem(id: number) {
  const i = mustGetItem(id);
  db.prepare("DELETE FROM profile_items WHERE id = ?").run(id);
  touch(i.profile_id);
}
