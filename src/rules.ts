import { fitsLocation, hoursApart, isUsState, utcOffset } from "./geo.ts";
import { ENGLISH_LEVELS, type Profile } from "./profiles.ts";
import type { Project } from "./vollna.ts";

/**
 * Checks a job's client preferences against one profile, without AI.
 * misses: preferences the profile doesn't meet. unknown: can't tell because a profile field is empty.
 * tz: how far the client's time zone is from the profile's (information, not a preference), or null.
 */
export type RuleResult = { misses: string[]; unknown: string[]; tz: string | null };

type Prefs = {
  minJobSuccessScore?: number | null;
  talentType?: string | null;
  risingTalent?: string | null;
  prefEnglishSkill?: string | null;
  locations?: string[] | null;
  languages?: unknown;
};

export function checkRules(job: Project, p: Profile): RuleResult {
  const misses: string[] = [];
  const unknown: string[] = [];
  const q = ((job as { preferredQualifications?: Prefs }).preferredQualifications ?? {}) as Prefs;
  const where = [p.state, p.country].filter(Boolean).join(", ");

  // Location: "US only" / "UK only", and preferred countries, regions or states.
  const locations = [...(q.locations ?? [])];
  if (job.usOnly && !locations.length) locations.push("United States");
  if (job.ukOnly && !locations.length) locations.push("United Kingdom");
  if (locations.length) {
    const want = locations.join(", ");
    if (!p.country) unknown.push(`Location: client wants ${want}. Add your country.`);
    else {
      const fits = locations.map((l) => fitsLocation(l, p.country, p.state));
      if (fits.includes(true)) { /* ok */ }
      else if (p.country === "United States" && !p.state && locations.some(isUsState)) unknown.push(`Location: client wants ${want}. Add your state.`);
      else if (fits.every((f) => f === false)) misses.push(`Location: client wants ${want}; you're in ${where}`);
      else unknown.push(`Location: client wants ${want} (not a place this app knows)`);
    }
  }

  // Job Success Score. "Rising Talent: Yes" means Rising Talent may apply without meeting it.
  const minJss = q.minJobSuccessScore;
  if (minJss) {
    const risingOk = q.risingTalent === "Yes" && p.badge === "rising_talent";
    if (risingOk) { /* ok */ }
    else if (p.jss == null) unknown.push(`JSS: client wants ${minJss}%+. Add your JSS.`);
    else if (p.jss < minJss) misses.push(`JSS: client wants ${minJss}%+; yours is ${p.jss}%`);
  }

  // Independent vs agency.
  if (q.talentType && /independent|agency/i.test(q.talentType)) {
    const want = /agency/i.test(q.talentType) ? "agency" : "independent";
    if (!p.talent_type) unknown.push(`Talent type: client wants ${q.talentType}. Set yours.`);
    else if (p.talent_type !== want) misses.push(`Talent type: client wants ${q.talentType}; you're ${p.talent_type}`);
  }

  // English level (Basic < Conversational < Fluent < Native or Bilingual).
  if (q.prefEnglishSkill) {
    const need = ENGLISH_LEVELS.findIndex((l) => l.toLowerCase() === q.prefEnglishSkill!.toLowerCase());
    if (need >= 0) {
      const have = ENGLISH_LEVELS.indexOf(p.english);
      if (have < 0) unknown.push(`English: client wants ${q.prefEnglishSkill}. Set your level.`);
      else if (have < need) misses.push(`English: client wants ${q.prefEnglishSkill}; yours is ${p.english}`);
    }
  }

  // Other languages.
  const langs = Array.isArray(q.languages) ? q.languages.map((l) => (typeof l === "string" ? l : (l as { name?: string })?.name)).filter((l): l is string => !!l) : [];
  const mine = new Set(p.languages.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (p.english) mine.add("english");
  for (const l of langs) {
    if (mine.has(l.toLowerCase())) continue;
    if (!p.languages) unknown.push(`Language: client wants ${l}. Add your languages.`);
    else misses.push(`Language: client wants ${l}`);
  }

  // Time zones the client prefers. Vollna hasn't sent this so far; any field named like "timezone(s)" is read
  // (text or a list), and the profile fits if its offset is one of the offsets listed.
  const mineTz = utcOffset(p.timezone);
  for (const [k, v] of Object.entries(q as Record<string, unknown>)) {
    if (!/time.?zone/i.test(k) || v == null) continue;
    const wanted = (Array.isArray(v) ? v : [v]).map((x) => (typeof x === "string" ? x : (x as { name?: string; label?: string })?.label ?? (x as { name?: string })?.name ?? "")).filter(Boolean);
    if (!wanted.length) continue;
    const want = wanted.join(", ");
    const offsets = wanted.map(utcOffset);
    if (mineTz == null) unknown.push(`Time zone: client wants ${want}. Add your time zone.`);
    else if (offsets.includes(mineTz)) { /* ok */ }
    else if (offsets.every((o) => o != null)) misses.push(`Time zone: client wants ${want}; you're ${p.timezone}`);
    else unknown.push(`Time zone: client wants ${want} (can't read it as a UTC offset)`);
  }

  // How far apart you and the client are.
  const c = (job as { clientDetails?: { countryTimezone?: string } }).clientDetails;
  const clientTz = utcOffset(c?.countryTimezone);
  const tz = clientTz != null && mineTz != null ? `Client's time: ${hoursApart(clientTz, mineTz)} (${c!.countryTimezone})` : null;

  return { misses, unknown, tz };
}
