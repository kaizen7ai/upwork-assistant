import { db } from "./db.ts";
import type { Project } from "./vollna.ts";

// Notifications (Integrations page): when a newly collected job is scored at or above your minimum score by any profile,
// it's sent to Telegram (from this app's server) and/or shown as a desktop notification (by any open page of the app).

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS notifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id     INTEGER NOT NULL UNIQUE,   -- each job is notified once
    title      TEXT NOT NULL,
    body       TEXT NOT NULL,
    url        TEXT,
    telegram   TEXT,                      -- "sent", or the error if sending failed; null when Telegram was off
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const getSetting = db.prepare("SELECT value FROM settings WHERE key = ?");
const setSetting = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
const get = (k: string) => (getSetting.get(k) as { value: string } | undefined)?.value ?? "";

/** Settings for the page. The bot token is never sent back, only whether one is saved and its last 4 characters. */
export function notifySettings() {
  const token = get("tg_token");
  return {
    minScore: Number(get("notify_min_score")) || 4,
    desktop: get("desktop_on") === "1",
    telegram: {
      enabled: get("tg_on") === "1",
      hasToken: !!token,
      tokenEnd: token ? token.slice(-4) : "",
      chatId: get("tg_chat_id"),
      lastError: get("tg_last_error") || null,
    },
  };
}

export function saveNotifySettings(b: { minScore?: unknown; desktop?: unknown; telegram?: { enabled?: unknown; token?: unknown; chatId?: unknown } }) {
  const was = notifySettings();
  if (b.minScore !== undefined) {
    const n = Number(b.minScore);
    if (!(Number.isInteger(n) && n >= 1 && n <= 5)) throw new Error("Minimum score must be 1 to 5");
    setSetting.run("notify_min_score", String(n));
  }
  if (b.desktop !== undefined) setSetting.run("desktop_on", b.desktop ? "1" : "0");
  const t = b.telegram;
  if (t) {
    if (typeof t.token === "string" && t.token.trim()) setSetting.run("tg_token", t.token.trim()); // blank keeps the saved token
    if (typeof t.chatId === "string") setSetting.run("tg_chat_id", t.chatId.trim());
    if (t.enabled !== undefined) {
      if (t.enabled && (!get("tg_token") || !get("tg_chat_id"))) throw new Error("Add the bot token and chat ID before turning Telegram on");
      setSetting.run("tg_on", t.enabled ? "1" : "0");
      if (t.enabled) setSetting.run("tg_last_error", "");
    }
  }
  // Only jobs collected after a channel is switched on are notified, so turning it on doesn't send the whole backlog.
  const now = notifySettings();
  if ((now.desktop && !was.desktop) || (now.telegram.enabled && !was.telegram.enabled)) {
    setSetting.run("notify_since", (db.prepare("SELECT datetime('now') AS t").get() as { t: string }).t);
  }
  return now;
}

// ---------- Telegram ----------

async function telegram(method: string, token: string, body?: object) {
  let r: Response;
  try {
    r = await fetch(`${process.env.TELEGRAM_API_URL || "https://api.telegram.org"}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("Couldn't reach Telegram. Check your internet connection.");
  }
  const d = (await r.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: unknown };
  if (r.status === 401 || r.status === 404) throw new Error("Telegram rejected the bot token. Copy it again from @BotFather.");
  if (!d.ok) throw new Error(`Telegram: ${d.description ?? `error ${r.status}`}`);
  return d.result;
}

const tokenFrom = (token: unknown) => (typeof token === "string" && token.trim()) || get("tg_token");

/** "Test connection": checks the token, then sends a test message to the chat. Uses what's typed, or the saved values. */
export async function testTelegram(b: { token?: unknown; chatId?: unknown }) {
  const token = tokenFrom(b.token);
  const chatId = (typeof b.chatId === "string" && b.chatId.trim()) || get("tg_chat_id");
  if (!token) throw new Error("Enter the bot token first");
  const bot = (await telegram("getMe", token)) as { username: string };
  if (!chatId) throw new Error(`The token works (bot @${bot.username}), but the chat ID is missing`);
  try {
    await telegram("sendMessage", token, { chat_id: chatId, text: "✅ Upwork Jobs is connected. Job notifications will arrive here." });
  } catch (e) {
    throw new Error(`The token works (bot @${bot.username}), but sending failed: ${(e as Error).message.replace(/^Telegram: /, "")}. Send your bot any message first, then check the chat ID.`);
  }
  return { bot: bot.username };
}

/** "Find my chat ID": the chat of the latest message sent to the bot. */
export async function findChatId(b: { token?: unknown }) {
  const token = tokenFrom(b.token);
  if (!token) throw new Error("Enter the bot token first");
  const updates = (await telegram("getUpdates", token)) as { message?: { chat: { id: number; first_name?: string; title?: string; username?: string } } }[];
  const chat = [...updates].reverse().find((u) => u.message)?.message?.chat;
  if (!chat) throw new Error("No messages found. Open your bot in Telegram, send it any message (e.g. “hi”), then try again.");
  return { chatId: String(chat.id), name: chat.title ?? chat.first_name ?? chat.username ?? "" };
}

// ---------- sending ----------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function budgetText(j: Project) {
  const b = j.budgetRaw;
  if (b?.type === "hourly") return `$${b.hourlyMin ?? "?"}–$${b.hourlyMax ?? "?"}/hr`;
  if (b?.type === "fixed") return `$${b.fixedAmount} fixed`;
  return "Budget not stated";
}

/** Called after a new job is scored. Notifies once if any profile scored at or above the minimum. */
export async function notifyScored(jobId: number, scores: Record<string, number>, calls: number | null) {
  const s = notifySettings();
  if (!s.desktop && !s.telegram.enabled) return;
  const row = db.prepare("SELECT raw, collected_at FROM jobs WHERE id = ?").get(jobId) as { raw: string; collected_at: string } | undefined;
  if (!row || row.collected_at < get("notify_since")) return;
  const names = new Map((db.prepare("SELECT id, name FROM profiles").all() as { id: number; name: string }[]).map((p) => [String(p.id), p.name]));
  const hits = Object.entries(scores).filter(([id, sc]) => sc >= s.minScore && names.has(id)).sort((a, b) => b[1] - a[1]);
  if (!hits.length) return;

  const j = JSON.parse(row.raw) as Project;
  const match = hits.map(([id, sc]) => `${names.get(id)} ${sc}/5`).join(", ");
  const body = [budgetText(j), match, calls != null ? `~${calls} calls/week` : null].filter(Boolean).join(" · ");
  const url = j.url ?? null;
  const added = db.prepare("INSERT OR IGNORE INTO notifications (job_id, title, body, url) VALUES (?, ?, ?, ?)").run(jobId, j.title, body, url);
  if (!added.changes) return; // already notified

  if (s.telegram.enabled) {
    const text = `<b>${esc(j.title)}</b>\n${esc(body)}` + (url ? `\n<a href="${esc(url)}">Open on Upwork</a>` : "");
    let result = "sent";
    try {
      await telegram("sendMessage", get("tg_token"), { chat_id: get("tg_chat_id"), text, parse_mode: "HTML", link_preview_options: { is_disabled: true } });
      setSetting.run("tg_last_error", "");
    } catch (e) {
      result = (e as Error).message;
      setSetting.run("tg_last_error", result);
    }
    db.prepare("UPDATE notifications SET telegram = ? WHERE job_id = ?").run(result, jobId);
  }
}

/** For desktop notifications: the ones after `after` (the pages poll this). */
export function notificationsAfter(after: number) {
  const s = notifySettings();
  const last = (db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM notifications").get() as { n: number }).n;
  const items = s.desktop && after >= 0
    ? db.prepare("SELECT id, job_id, title, body, url FROM notifications WHERE id > ? ORDER BY id LIMIT 10").all(after)
    : [];
  return { desktop: s.desktop, last, items };
}
