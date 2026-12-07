# Upwork Assistant

A local web app that collects Upwork jobs, scores them against your freelancer profiles with Claude, and helps you apply and follow up: proposals, milestones, budget checks, client replies, and a chat about each job.

It runs on your own computer. Your jobs, profiles, conversations and files stay in a local SQLite database.

## What it does

**Jobs**
- Collects new jobs from your [Vollna](https://www.vollna.com) feeds in the background.
- Scores every new job 1–5 for each of your profiles with Claude, with a short reason, and highlights the best matches.
- Shows the client at a glance: spend, hire rate, rating, reviews, location and time zone, and past contracts.
- Tracks each job's stage: opened, saved, applied (with which profile), viewed, interviewing, declined.

**Applying**
- **Write proposal:** Claude writes a cover letter and screening answers from your profile, portfolio and one of your proposal prompts. Add a guide ("shorter, lead with the Shopify project") or let it rewrite your draft.
- **Divide into milestones:** splits a fixed price into deliverables with due dates and amounts that add up to your total.
- **Estimate:** checks whether the posted budget and timeline are realistic and gives Claude's own estimate.
- **Submit proposal pop-up:** logs what you sent (rate, milestones, Connects, boost) and marks the job as applied.

**Interviews**
- Keep the conversation with each client. Paste their message and add a guide, and Claude writes the reply in your voice (using your message prompts).
- Edit, copy or delete messages; mark a draft as sent.

**Ask Claude**
- A chat beside any job (and a separate one for each interview) about fit, red flags, rate, or what to say and ask. Claude sees the job, the client, your profile and what you already have for the job.

**Files and web search, everywhere Claude works**
- **Job files:** attach files to a job once; every Claude feature for that job reads them.
- **Files in a prompt box:** attach, paste (Ctrl+V) or drop files into a prompt box; only that feature reads them.
- Any format: PDF, Word, images, text and code go to Claude directly; Excel, PowerPoint, zip and other formats are opened in Claude's code sandbox.
- Ask for a file and Claude makes one (PDF, Word, Excel, PowerPoint, CSV, chart…) to download.
- A **Web search** switch on every Claude feature (off by default, remembered per place).

**More**
- **Profiles:** your Upwork profiles with overview, resume (import from PDF, Word, text or Markdown), portfolio pieces, proposal prompts and message prompts.
- **Stats:** for any time range, the funnel from collected to applied, viewed and interview, plus why applications were declined, Connects spent, time to bid, and match quality.
- **Integrations:** Telegram messages and desktop notifications for new jobs that score at or above your minimum.

## Requirements

- **Node.js 22.13 or newer** (the app uses the built-in `node:sqlite` module). Developed on Node.js 26.
- A **Vollna API token**, to collect jobs.
- A **Claude API key**, for scoring, writing and chat. Without it the app still collects and shows jobs.

## Setup

```bash
git clone https://github.com/kaizen7ai/upwork-assistant.git
cd upwork-assistant
npm install
cp .env.example .env      # on Windows: copy .env.example .env
```

Open `.env` and fill in:

| Variable | Required | What it is |
|---|---|---|
| `VOLLNA_API_TOKEN` | yes | Create one at https://www.vollna.com/dashboard/team/api-tokens |
| `ANTHROPIC_API_KEY` | for Claude features | Create one in the [Claude Console](https://console.anthropic.com) under API keys |
| `CLAUDE_MODEL` | no | Model for rescoring, estimates, milestones and chat. Default `claude-opus-5-5` |
| `FIRST_SCORE_MODEL` | no | Model for the first, automatic score of each new job. Default `claude-haiku-5-5` (cheaper for high volume) |
| `PROPOSAL_MODEL` | no | Model for proposals and replies. Default `claude-opus-5-5` |
| `PORT` | no | Web server port. Default `4000` |

Then start it:

```bash
npm start
```

Open http://localhost:4000. To get going:

1. **Feeds:** add a Vollna feed.
2. **Profiles:** add your Upwork profile (overview, resume, portfolio) and at least one proposal prompt.
3. **Jobs:** switch on **AI match scoring**.

Stop the app with Ctrl+C. Run `npm run typecheck` to check the TypeScript.

## Your data

Everything is stored in `data/app.db` (SQLite), in the folder you start the app from. That includes jobs, scores, profiles, conversations, proposals, and the files you attach or Claude makes. `data/` and `.env` are in `.gitignore`, so they are never committed. Back up `data/` if you want to keep your history.

The app sends data only to Vollna (to collect jobs), to the Claude API (when scoring, or when you use a Claude feature), and to Telegram (if you turn notifications on).

## Costs

Claude features use your own API key and are billed by Anthropic:

- Scoring runs automatically on every new job while AI match scoring is on. Switch it off on the Jobs page to stop it.
- Everything else (proposals, replies, estimates, milestones, chat) runs only when you click.
- Web search and Claude's code sandbox add a little cost when used.

## Tech

Node.js with TypeScript run by [tsx](https://github.com/privatenumber/tsx), the built-in `node:http` server and `node:sqlite` database, and the [Anthropic TypeScript SDK](https://github.com/anthropics/anthropic-sdk-typescript). The pages are plain HTML and JavaScript, served from `src/`. No build step.
