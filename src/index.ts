import fs from "node:fs";

// The Vollna API token lives in .env (VOLLNA_API_TOKEN=...).
if (fs.existsSync(".env")) process.loadEnvFile(".env");

const { startCollecting } = await import("./collector.ts");
const { hasToken } = await import("./vollna.ts");
const { startWeb } = await import("./web.ts");
const { startScoring, hasKey, isEnabled, MODEL } = await import("./scorer.ts");

startWeb(Number(process.env.PORT) || 4000);

// Claude scoring (ANTHROPIC_API_KEY in .env). Turned on/off from the Jobs page.
startScoring();
if (!hasKey()) console.log("ANTHROPIC_API_KEY is not set, so job scoring is unavailable. Add it to .env and restart.");
else console.log(`Job scoring with ${MODEL} is ${isEnabled() ? "ON" : "OFF"} (switch it on the Jobs page).`);

if (!hasToken()) {
  console.log("VOLLNA_API_TOKEN is not set. Add it to .env (see .env.example) and restart.");
} else {
  const n = startCollecting();
  console.log(n ? `Collecting from ${n} feed(s). Press Ctrl+C to stop.` : "No active feeds. Add one on the Feeds page.");
}
