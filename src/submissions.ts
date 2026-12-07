import { db } from "./db.ts";
import { allProfilesFull } from "./profiles.ts";
import { setState } from "./pipeline.ts";

// The proposal you sent on Upwork, logged with all its details (the "Submit proposal" pop-up).
// One per job; saving again updates it. Saving also marks the job as applied with that profile.

db.exec(`
  CREATE TABLE IF NOT EXISTS submissions (
    job_id        INTEGER PRIMARY KEY,
    profile_id    INTEGER NOT NULL,
    pay_type      TEXT NOT NULL CHECK (pay_type IN ('hourly', 'fixed')),
    hourly_rate   REAL,                 -- hourly: your bid per hour
    fixed_mode    TEXT,                 -- fixed: 'milestone' | 'project'
    milestones    TEXT NOT NULL DEFAULT '[]', -- fixed: JSON [{ description, due, amount }]
    total         REAL,                 -- fixed: total price (sum of milestones, or the project bid)
    fee_pct       REAL NOT NULL,        -- Upwork service fee you saw, in %
    duration      TEXT,                 -- fixed: "How long will this project take?"
    connects      INTEGER,              -- Connects the proposal cost
    boost         INTEGER NOT NULL DEFAULT 0, -- extra Connects bid to boost
    cover_letter  TEXT NOT NULL,
    answers       TEXT NOT NULL DEFAULT '[]', -- JSON [{ question, answer }]
    attachments   TEXT NOT NULL DEFAULT '',
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export const DURATIONS = ["Less than 1 month", "1 to 3 months", "3 to 6 months", "More than 6 months"];

type Row = Record<string, unknown> & { milestones: string; answers: string };
const parse = (r: Row | undefined) => r && { ...r, milestones: JSON.parse(r.milestones), answers: JSON.parse(r.answers) };

export const getSubmission = (jobId: number) => parse(db.prepare("SELECT * FROM submissions WHERE job_id = ?").get(jobId) as Row | undefined) ?? null;

const num = (v: unknown) => (v === "" || v == null ? NaN : Number(v));
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Validates and saves the submission, then marks the job as applied with that profile. */
export function saveSubmission(jobId: number, b: Record<string, unknown>) {
  const job = db.prepare("SELECT budget_type, connects FROM jobs WHERE id = ?").get(jobId) as { budget_type: string | null; connects: number | null } | undefined;
  if (!job) throw new Error("Job not found");
  const profileId = Number(b.profileId);
  if (!allProfilesFull().some((p) => p.id === profileId)) throw new Error("Pick the profile you propose with");

  // Contract type and base Connects are set by the job; only when the job doesn't say do we take yours.
  const jobType = job.budget_type === "fixed" || job.budget_type === "hourly" ? job.budget_type : null;
  const payType = jobType ?? (b.payType === "fixed" ? "fixed" : b.payType === "hourly" ? "hourly" : null);
  if (job.connects != null) b = { ...b, connects: job.connects };
  if (!payType) throw new Error("Pick hourly or fixed price");
  const fee = num(b.feePct);
  if (!(fee >= 0 && fee < 100)) throw new Error("Service fee must be between 0 and 99%");

  let hourly: number | null = null, mode: string | null = null, total: number | null = null, duration: string | null = null;
  let milestones: { description: string; due: string; amount: number }[] = [];
  if (payType === "hourly") {
    hourly = num(b.hourlyRate);
    if (!(hourly > 0)) throw new Error("Enter your hourly rate");
  } else {
    mode = b.fixedMode === "project" ? "project" : "milestone";
    if (mode === "milestone") {
      const list = Array.isArray(b.milestones) ? b.milestones : [];
      milestones = list.map((m: Record<string, unknown>) => ({ description: str(m?.description), due: str(m?.due), amount: num(m?.amount) }));
      if (!milestones.length) throw new Error("Add at least one milestone");
      milestones.forEach((m, i) => {
        if (!m.description) throw new Error(`Milestone ${i + 1}: add a description`);
        if (!(m.amount > 0)) throw new Error(`Milestone ${i + 1}: enter an amount`);
      });
      total = milestones.reduce((s, m) => s + m.amount, 0);
    } else {
      total = num(b.total);
      if (!(total > 0)) throw new Error("Enter your bid for the project");
    }
    duration = str(b.duration);
    if (!DURATIONS.includes(duration)) throw new Error("Pick how long the project will take");
  }

  const coverLetter = str(b.coverLetter);
  if (!coverLetter) throw new Error("Write or paste the cover letter");
  const answers = (Array.isArray(b.answers) ? b.answers : []).map((a: Record<string, unknown>) => ({ question: str(a?.question), answer: str(a?.answer) }));
  const missing = answers.findIndex((a) => !a.answer);
  if (missing >= 0) throw new Error(`Answer screening question ${missing + 1}`);
  const connects = b.connects === "" || b.connects == null ? null : Math.max(0, Math.round(num(b.connects))) || 0;
  const boost = Math.max(0, Math.round(num(b.boost))) || 0;

  db.exec("BEGIN");
  try {
    db.prepare(`
      INSERT INTO submissions (job_id, profile_id, pay_type, hourly_rate, fixed_mode, milestones, total, fee_pct, duration, connects, boost, cover_letter, answers, attachments)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET profile_id = excluded.profile_id, pay_type = excluded.pay_type, hourly_rate = excluded.hourly_rate,
        fixed_mode = excluded.fixed_mode, milestones = excluded.milestones, total = excluded.total, fee_pct = excluded.fee_pct,
        duration = excluded.duration, connects = excluded.connects, boost = excluded.boost, cover_letter = excluded.cover_letter,
        answers = excluded.answers, attachments = excluded.attachments, updated_at = datetime('now')
    `).run(jobId, profileId, payType, hourly, mode, JSON.stringify(milestones), total, fee, duration, connects, boost,
      coverLetter, JSON.stringify(answers), str(b.attachments));
    setState(jobId, { applied: true, profileId });
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return getSubmission(jobId);
}
