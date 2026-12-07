// Vollna API client. Docs: https://www.vollna.com/docs/api-reference/introduction
// Auth: X-API-TOKEN header. Limits: 30 requests/min per team; each job costs 1 credit the
// first time it's returned in a billing period (repeats are free).

const BASE = "https://api.vollna.com/v1";

export const hasToken = () => Boolean(process.env.VOLLNA_API_TOKEN?.trim());

async function call<T>(path: string): Promise<T> {
  const token = process.env.VOLLNA_API_TOKEN?.trim();
  if (!token) throw new Error("VOLLNA_API_TOKEN is not set in .env");
  const res = await fetch(BASE + path, {
    headers: { "X-API-TOKEN": token, Accept: "application/json" },
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    const msg = [body.error, body.message].filter(Boolean).join(": ") || text.slice(0, 200) || res.statusText;
    throw new Error(`Vollna API ${res.status}: ${msg}`);
  }
  return body as T;
}

// ---------- filters ----------

export type VollnaFilter = { id: number; name: string };

export async function listFilters(): Promise<VollnaFilter[]> {
  return (await call<{ data: VollnaFilter[] }>("/filters")).data ?? [];
}

// ---------- projects (jobs) ----------

export type ClientDetails = {
  paymentMethodVerified?: boolean;
  country?: string;
  city?: string;
  countryTimezoneTime?: string;
  countryTimezone?: string; // e.g. "America/Sao_Paulo (UTC-03:00)"
  totalSpent?: string;
  totalHires?: number;
  hireRate?: number;
  avgHourlyRatePaid?: number;
  rating?: number;
  reviews?: number;
  registeredAt?: string;
  jobsPosted?: number;
  jobsOpen?: number;
  jobsActive?: number;
  totalHoursPaid?: number;
  industry?: string;
  companySize?: string;
};

export type Project = {
  title: string;
  description: string | null;
  skills: string[];
  url: string | null;
  publishedAt: string | null;
  publishedTimestamp: number | null;
  usOnly?: boolean;
  ukOnly?: boolean;
  durationLabel: string | null;
  engagementLabel: string | null;
  experienceLevel: string | null;
  jobType: string | null;
  connectsPrice: number | null;
  isFeatured: boolean | null;
  categories: string[];
  budget: { type: string; amount: string } | null;
  budgetRaw: { type: "hourly" | "fixed" | "no"; fixedAmount: number | null; hourlyMin: number | null; hourlyMax: number | null } | null;
  clientDetails: ClientDetails | null;
};

export type Credits = { remaining: number; reset_date?: string };

/** The newest jobs matching a Vollna filter. */
export async function fetchProjects(filterId: number, limit = 20): Promise<{ projects: Project[]; credits: Credits | null }> {
  const r = await call<{ data: Project[]; credits?: Credits }>(`/filters/${filterId}/projects?limit=${limit}`);
  return { projects: r.data ?? [], credits: r.credits ?? null };
}
