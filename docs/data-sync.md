# Real officials and voting records: setup and operations

The site stays static, with three additions:

```
Congress.gov ─┐
senate.gov ───┤   sync Worker (workers/sync)        D1 database "pillory"        Pages Functions (functions/)
Open States ──┼──▶ daily Cron + manual /run ───────▶ officials, bills, votes, ───▶ /reps/, /reps/<name>/,
county JSON ──┘   logs every step to sync_log       vote_positions, …             /laws/, /laws/bills/<id>/, /bodies/<slug>/
```

Everything shown carries a source URL. The database refuses rows without one.

## One-time setup in Cloudflare (about 15 minutes, all in the dashboard)

1. **Create the database.** Go to Storage & Databases → D1 → **Create database**, name it `pillory`, and copy its **Database ID**.
2. **Point the Worker at it.** In GitHub, edit `workers/sync/wrangler.toml` and replace `REPLACE_WITH_D1_DATABASE_ID` with that ID. Merge it.
3. **Deploy the sync Worker.** Go to Workers & Pages → **Create** → Workers → **Import a repository**:
   - Repository: `ThePillory/thepillory-web`
   - Root directory: `workers/sync`
   - Deploy command: leave the default (`npx wrangler deploy`)

   It deploys as `pillory-sync`, with the daily Cron Trigger from `wrangler.toml` (11:00 UTC) and its background-run Durable Object. The other crons in `wrangler.toml` belong to the weekly email ([email.md](email.md)): a once-a-minute job for confirmation emails and admin requests, and two Monday 00:00/01:00 UTC crons, of which only the one at Sunday 5 p.m. Pacific starts the send. The Worker creates the database tables itself on its first run.
4. **Add the Worker's secrets.** In `pillory-sync` → Settings → **Variables and Secrets**, add each of these as type *Secret*:

   | Name | Value |
   |---|---|
   | `CONGRESS_API_KEY` | your api.congress.gov key |
   | `OPENSTATES_API_KEY` | your v3.openstates.org key |
   | `SYNC_TOKEN` | any long random string (it's the password for the manual run link) |
   | `ANTHROPIC_API_KEY` | Claude API key, for the AI-drafted constitutional analysis (see [analysis.md](analysis.md)) |
   | `COURTLISTENER_API_TOKEN` | courtlistener.com API token, for checking case citations |
   | `FEC_API_KEY` | a separate api.data.gov key (sign up at api.data.gov with another email), for campaign funding, so funding and votes don't share one key's 1,000-an-hour limit |
5. **Give the website read access.** In the Pages project `thepillory-web` → Settings → **Bindings** → Add → **D1 database**:
   - Variable name: `DB`
   - Database: `pillory`

   Add it for Production (and Preview, if you want previews to show real data). Then redeploy the site: Deployments → latest → **Retry deployment**.
6. **Recommended: Workers Paid ($5/month).** The Free plan allows only 50 outbound requests and 10 ms of CPU per run. That's enough for daily updates, but the first backfill of a year of House and Senate votes (a few thousand requests) would take many manual runs, and a busy run can hit the CPU limit. On Paid, set `MAX_SUBREQUESTS = "900"` in `workers/sync/wrangler.toml` and the backfill finishes in a few runs.

## Running the sync

- **Automatically:** every day at 11:00 UTC (4 a.m. Pacific).
- **Manually:** open this link in any browser:

  ```
  https://pillory-sync.<your-subdomain>.workers.dev/run?token=<SYNC_TOKEN>
  ```

  It answers right away with `"status": "started"` and does the work in the background. Opening it again while a run is going says `"already running"`, and never starts a second one.

  To replace a run in progress, for example after a deploy so the new code takes over, open `/run?restart=1&token=<SYNC_TOKEN>`. To stop a run without starting another, open `/stop?token=<SYNC_TOKEN>`. Either way, a round already in progress finishes the requests it's making (up to about 12 minutes) and keeps what it saved; it then neither schedules more rounds nor overwrites the new run's status.
- **Check progress:** open the status link:

  ```
  https://pillory-sync.<your-subdomain>.workers.dev/status?token=<SYNC_TOKEN>
  ```

  Under `run`, `status` reads `running` or `finished`. `round` counts the rounds so far, and `outcome` ends as `up to date` when everything is loaded. `counts` shows how many officials, bills, votes and positions are loaded, and `recent_log` lists each step's latest result.

How background runs work: a run happens inside a Durable Object (`SyncRunner`, created automatically on deploy) in rounds. A round starts steps for 10 minutes (`ROUND_MS`); once that time is used up it **starts no more steps** (they aren't logged or read) and returns, well inside Cloudflare's 15-minute limit for one alarm. When a round stopped at its request or time budget (a step "partial" on "run time limit reached" or "request budget used up", whatever the step, or steps it never started), the next round starts a second later, up to 20 rounds per run; it runs only those steps (and any that stopped on a temporary error), never again a step that finished earlier in the run, and **the steps that haven't had a turn yet in this run go first** (then the ones continuing), so a few long steps that stop at the budget every round can't use every round's time (on November 30, 2026, `federal-funding`, `county-meetings`, `dark-money`, `federal-lobbying` and `history-funding` took all 20 rounds of a run and the steps after them, `coverage-gaps`, `page-summaries`, source health and the usage check, never ran). A step that stops on a temporary error is tried twice in a run (`TEMP_TRIES`), then waits for the next day's run, so a source that's down isn't retried for minutes every round. **A run never blocks the next day's:** analysis rounds are capped at 10 even when a round is cut off at the limit and restarted by its safety alarm (before, only finished rounds counted, so a round cut off each time restarted forever and every daily cron was turned away as "already running", from Nov 30 to Dec 2, 2026); a run older than 6 hours (`RUN_MAX_MS`) ends at its next alarm, and the daily cron replaces it; either way a `sync-run` line says which run it was, its phase and round. A step that runs out of time inside itself (`BudgetExhausted`) is "partial", not an error, so it isn't blocked for the rest of the day. The page summaries take minutes: the `page-summaries` step starts only with 5 minutes of the round left (`SUMMARIES_ROUND_MIN_MS`), and at the end of every run, after the analysis, they're built in a round of their own (the "summaries" phase). Until November 30, 2026 they were built at the end of every round, after its time was used, and ran past the 15-minute limit: Cloudflare cut each run off after its first round (every run from November 28 to 30 was one round of 36–37 lines, with federal-funding "partial, run time limit reached, 0 members read"). Each round first sets a safety alarm 16 minutes ahead: a round that finishes replaces it, and a round cut off at the limit is picked up by it, so the rest of the run still happens. A round cut off this way, and an error that ends a run or an analysis round, is **its own line in `sync_log`** (step `sync-run`, status `error`; a temporary error that retries the round, `partial`), never silent. `/status` lists each round under `run.rounds`: its start, its end and how it ended ("stopped at its time budget; the next round started", "stopped on a temporary error…", "finished: nothing left for another round", "finished with work left after 20 rounds", "cut off at Cloudflare's 15-minute limit…", "ended the run with an error"), plus `interrupted_rounds` (`noteInterrupted()` in `src/run-state.js`). The money steps run early: `executive-funding` and `federal-funding` come right after the officials and the Congress and California votes, before the other states' votes, the meetings, the executive orders' court records, the issues pages and the history steps, so they get time in a run's first round (`test/sync-rounds.test.mjs`). Anything held back by a daily limit (Open States) continues with the next daily sync. The daily Cron Trigger starts runs the same way.

After the sync, the same run drafts constitutional analyses of new bills (step `analysis`; see [analysis.md](analysis.md)). `/analyze?token=<SYNC_TOKEN>` runs only that step.

Temporary D1 errors ("Network connection lost", "… caused object to be reset" and the like) are retried automatically, up to 4 times with increasing waits (`workers/sync/src/d1retry.js`). Any other database error fails the step and is logged.

**Temporary errors from a source** (HTTP 408, 425, 429, 5xx including Cloudflare's 520–530) are retried inside the request, up to 3 times, waiting 2, 6 and 18 seconds (or what the source's `Retry-After` asks, up to a minute). If the source still isn't answering, the step is logged `partial` ("temporary error, tried again later") rather than failed, and the run tries it again in a round about 5 minutes later (`TEMPORARY_RETRY_MS`), within the 20-round limit. A Governor's executive orders page past the last one (404) means the list is done. A California bill whose leginfo history times out is postponed to the next round while the other bills continue. `/status` shows `retries` for each round.

**Which keys the Worker sees.** `/status` includes `keys`: for each secret, whether it's set (never its value), any similar-looking names that are set instead (for example `FEC_API_KEY ` with a trailing space, or `fec_api_key`), and which key the funding step is using. If `FEC_API_KEY` reads `false`, the Worker isn't receiving it: add it under `pillory-sync` → Settings → Variables and Secrets as a **Secret** (Encrypt), on the Worker named `pillory-sync` (not the Pages project). `wrangler.toml` sets `keep_vars = true`, so variables added in the dashboard are kept when the Worker is deployed.

Each step (county officials, state officials, federal officials, House votes, Senate votes, state votes) logs `ok`, `partial` (stopped at a limit; resumes next run), `skipped` (nothing due) or `error`, with the message. One failing source never stops the others. A step that fails is skipped for the rest of that day's rounds ("failed earlier today …") and tried again in the next day's run; a manual `/run` tries it again right away, for example after a fix is deployed. Worker logs are also in the dashboard under `pillory-sync` → Logs.

### What each step fetches, and how often

| Step | Source | Frequency and what's new |
|---|---|---|
| County officials | `data/county-officials.json` on the live site | daily, asked with its ETag: unchanged (304) skips the step |
| State officials | Open States `people.geo` (a point in San Andreas: records Calaveras's districts as `home_districts`), then `people?jurisdiction=ca` (every current legislator, about 120, picked out by their `lower`/`upper` role) | weekly (about 4 requests), counted from the last run that loaded every legislator; fewer than 100 changes nothing and is an error |
| Federal officials | Congress.gov `member?currentMember=true` (every current member, about 540), and `member/{id}` for each member's full name and website | the list once per calendar day (3 requests); each member's detail when first seen and then every 30 days, spread over runs so the vote steps keep their budget. A list shorter than 400 members changes nothing |
| Every state's officials (`all-state-officials`) | `data/states/people/<st>.json` on the live site (built weekly from Open States' public people data; see [states.md](states.md)) | each state weekly, in priority order (1 request a state); keeps half the round's request budget for later steps; a file listing fewer than half of a chamber on record marks nobody inactive |
| Senate classes | congress-legislators `legislators-current.json`: which of its state's two seats each senator holds (class 1, 2 or 3), into `officials.senate_class` (migration 0043), so a Senate race's open-seat line names the senator whose seat is up. See [candidates.md](candidates.md), "Incumbency" | weekly (1 request); fewer than 90 senators with a class changes nothing and is an error |
| Executive officials | congress-legislators `executive.json` (President, Vice President), whitehouse.gov's Cabinet page, `data/state-executive-officials.json` (California's statewide offices). See [executive.md](executive.md) | daily (3 requests); a Cabinet page with fewer than 8 members changes nothing and is an error |
| House votes | Congress.gov `house-vote/{congress}/{session}`, with detail (party totals), members and the bill title | daily: the list's first page gives the session's vote count, and the same count as when every vote was saved skips the step (Congress.gov has no ETag); otherwise only roll calls not already in D1 with totals. Every member's position and the totals are saved. Votes saved before migration 0005 have no totals, so each is read once more (2 requests) to fill them in |
| Senate votes | senate.gov `vote_menu_{congress}_{session}.xml`, then each vote's XML | daily: each vote list is asked with its ETag / Last-Modified, and a 304 skips it; otherwise as House votes: every senator's position (matched by LIS ID, or state and last name) and the `<count>` totals |
| State hearings | Open States `committees` (with memberships) weekly, then `events` for upcoming dates | daily (1 to 3 requests; a few more once a week); runs before state votes so the daily cap can't starve it |
| County meetings | The county's **Tyler Meeting Manager** (since September 2026): `meetingInformation/getMeetingInformationByDate` (JSON: every Board of Supervisors and Planning Commission meeting, its agenda status, item titles and video), then each posted agenda's PDF (`meetingInformation/Agenda/false/{id}` for the Board; the Planning Commission posts only the packet, `Agenda/true/{id}`, whose first pages are the agenda). Items, sections, departments and attachment names come from the PDF text; how to comment from the PDF's first page, read line by line in position order (the plain text of the Board's first page comes out shuffled). Board packets (often over 100 MB) are linked, never downloaded; a PDF over `TYLERMM_PDF_MAX_BYTES` (25 MB) is linked but not read. Meetings saved earlier from the former IQM2 portal stay; a meeting both systems list is kept once (the IQM2 copy is dropped unless it already has items). `COUNTY_MEETING_SOURCES` picks the readers (`tylermm`, default; add `iqm2` to read the old portal too) | the list once a day (1 request, from `MEETING_BACKFILL_DAYS` ago to 45 days ahead); each agenda PDF once per posting, again only when the county re-posts it, and a PDF that couldn't be read the next day. No robots.txt; still one request every `TYLERMM_MIN_INTERVAL_MS` (10 s), at most `TYLERMM_DAILY_LIMIT` (20) a day |
| State votes | Open States `bills?include=votes&updated_since=…` for the current CA session | only bills updated since the last run, with every legislator's position and the totals (`counts`). The whole session is read again after migration 0005, and again whenever more legislators are loaded than when the last full read started (a position is saved only for a loaded legislator), so earlier votes get every member's position; capped at `OPENSTATES_DAILY_LIMIT` (default 250/day), one call every 6.5 s, so that takes a day or two. While the weekly load of every legislator is due, state votes and state hearings leave `OPENSTATES_OFFICIALS_RESERVE` (10) of the day's Open States requests for it (a full load takes about 4) |
| Other states' votes (`other-state-votes`) | Open States `bills?jurisdiction=<st>&session=…&updated_since=…&include=votes`, for each state bulk-loaded by the "Load state votes" workflow (see [states.md](states.md)) | after California's step; at most `STATE_VOTES_API_DAILY` (60) pages a day, within `OPENSTATES_DAILY_LIMIT`; positions go to `state_positions` |
| Bill outcomes | Congress.gov bills updated since the last scan, then each bill's `actions` when its latest action mentions the President, a veto or a law; leginfo's bill history for each California bill with a final-passage vote in both houses | the first scan reads the whole Congress (about 60 list pages); afterwards only new activity, bills awaiting action daily (federal) or every 3 days (California); leginfo one request every 2 s, at most `LEGINFO_DAILY_LIMIT` (1,500) a day |
| Executive orders | Federal Register API (the President's, this term); gov.ca.gov's "Executive orders" feed and each new post (the Governor's) | daily: first one Federal Register request for the newest order and the count, and the full list only when either changed; the Governor's feed back to its start once, then its first page with its ETag (a 304 reads nothing more); gov.ca.gov one request every 2 s, at most `GOVCA_DAILY_LIMIT` (300) a day |
| Nominations | Congress.gov `nomination/{congress}`, civilian only | the whole Congress once (about 10 requests), then only changes since the last scan |
| Campaign funding | FEC API (its own key, `FEC_API_KEY`; else `CONGRESS_API_KEY` at half the pace): live communities' members first (`LIVE_HOUSE_DISTRICTS`), then their states' delegations, then everyone else; each member's totals, PAC contributions (line 11C), donors' employers and outside spending, for the current and previous two-year period; FEC IDs from the congress-legislators crosswalk. See [funding.md](funding.md) | weekly, and daily for 7 days after each FEC and LDA deadline (`src/cadence.js`); one request every 4 s, at most `FEC_DAILY_LIMIT` (3,000) a day; first full load about 3 days, then the current period weekly and the previous one every 90 days. A member's period read again writes only rows that changed |
| Lobbying | lda.gov reports that mention each current-Congress bill with a final-passage vote | weekly, and daily for 7 days after each LDA and FEC deadline; one request every 3 s, at most `LDA_DAILY_LIMIT` (1,200) a day; each bill again every 30 days |
| Law votes (`law-votes`) | `data/taxes/corporate-tax-laws.json` on the live site; Congress.gov `bill/{congress}/{type}/{number}` and its `actions` (the recorded votes); each roll call's House Clerk or senate.gov XML | daily, but each listed law is read once (`law_votes_<bill id>` in `sync_state`), so afterwards it reads one small file; through the history readers, ahead of the history's newest-first order |
| Page summaries | Nothing outside: D1 only (`src/summaries.js`, migration 0010). Builds `bill_list` (one row per bill with a recorded vote: latest vote dates, counts, the latest final-passage vote's result and totals, the final action, and whether the relevance check set it aside), `official_stats` (each official's recorded votes, counted from `vote_positions` and `state_positions`, 25 officials per statement) and `state_coverage` (each state's loaded legislators, executives, bills, votes and dates) | at the end of a round and after the analysis step, at most once an hour (`SUMMARIES_MIN_MINUTES`), and only when votes, bills, outcomes or relevance checks changed (a fingerprint of counts and latest timestamps). An upsert writes only the rows whose values changed (`bill_list` has eight indexes, and every row and index entry written is billed: rewriting all of it every round was most of October 2026's Cloudflare bill; see "What Cloudflare costs"). On a database where they've never been built (just after migration 0010), at the start of the run too. To rebuild now: `/summaries?token=<SYNC_TOKEN>` |

### How often each source updates

Nothing runs more often than its source changes (November 2026). A run that finds nothing new does almost nothing: no D1 writes, and only the few reads that tell it so.

**How it's decided.** The sync Worker keeps its one daily cron. Before each step, `stepDue()` in `src/cadence.js` reads the step's `cadence_<step>` row in `sync_state` (when it last finished, whether a pass is still open, whether it's complete) and skips it with a logged reason ("not due: runs weekly; last finished 2026-11-11, next 2026-11-18", "complete: fully loaded on …") when it isn't due. A weekly pass that stops at a daily limit or the round's budget stays open and continues the next day until it's done. Within a run, a step that finished in the first round isn't run again in the run's later rounds (only the page summaries are, at most hourly); before, every step ran again in every round, up to 22 rounds a day. The GitHub workflows keep their daily cron too, and a `gate` job (`tools/schedule_gate.mjs`, the same rules) decides whether the work runs that day; a run started by hand always runs. Filing deadlines come from the agencies' own rules, computed for any year (no list to keep up): LDA quarterly reports on the 20th of January, April, July and October, LD-203 on January 30 and July 30; FEC quarterly reports on January 31, April 15, July 15 and October 15, and in federal election years the pre-general (12 days before) and post-general (30 days after) reports; a weekend deadline moves to the Monday. Weekly workflows run on Mondays.

| Job | How often its source changes | How often it runs | "Nothing new" check |
|---|---|---|---|
| House votes (`house-votes`) | when the House sits | daily | the session's vote count on Congress.gov's list (no ETag); same count as when every vote was saved → skipped |
| Senate votes (`senate-votes`) | when the Senate sits | daily | ETag / Last-Modified on senate.gov's vote lists → 304 skips |
| State votes (`state-votes`, `other-state-votes`) | when legislatures sit | daily | Open States `updated_since` |
| County meetings (`county-meetings`) | agendas posted a few days ahead | daily | each agenda PDF read once per posting (file ID) |
| Executive orders (`executive-orders`) | any day | daily | the Federal Register's count and newest order; the Governor's feed with its ETag |
| Bill outcomes (`bill-outcomes`) | any day | daily | Congress.gov `updateDate`; California bills awaiting action every 3 days |
| Passage without a recorded vote (`bill-passages`) | any day | daily | Congress.gov `fromDateTime` on the bill list; a bill's cosponsors, related bills and committee report read again only when its `updateDate` changes |
| Discharge petitions (`discharge-petitions`) | when members sign | daily; a petition filed over a year ago every 30 days | the Clerk's list read each run; each petition's page only when due |
| Stock trades ("Load stock trades") | reports filed within 45 days of a trade | weekly (Mondays) | only reports not in D1 |
| Scanned 278-T reports read by AI (`scanned-trades`) | when the executive branch files a scanned report | weekly, up to `SCANNED_TRADES_DAILY` reports | only reports not read yet |
| Source health, page summaries, usage check | — | daily (summaries at most hourly, only when their fingerprint changed) | — |
| County officials | when a person edits the file | daily | ETag on `data/county-officials.json` → 304 skips |
| Campaign money and lobbying (`executive-funding`, `dark-money`, `federal-funding`, `committee-bills`, `federal-lobbying`, `lobbying-contributions`) | on filing deadlines | weekly; daily for 7 days after each LDA and FEC deadline | each record's own refresh interval; `ca-campaign.json`'s build stamp |
| Officials' and candidates' websites (`issues-pages`, `candidate-platforms`) | rarely | weekly (daily while a pass is open) | each site again after 90 days |
| Time Machine (`history-*`) | never (past years) | until fully loaded, then skipped as "complete" until January, when last year joins the history | — |
| Candidate data ("Refresh candidate data") | on FEC filing deadlines | weekly; twice a day for 7 days after each FEC deadline | the candidates read longest ago |
| Election data ("Refresh election data") | in election season | daily from 60 days before an election in `data/elections/dates.json` (California's every election, every state's general) until it's certified (California: 38 days after), weekly otherwise | files committed only when they change |
| Measure Constitution sections ("Draft measure Constitution sections") | court records, rarely | weekly | — |
| Net worth ("Load net worth reports") | annual reports, due May 15 | daily May 1 – August 31, weekly otherwise | only reports not read by this parser |
| Supreme Court ("Refresh Supreme Court data") | during the term | daily October – June, weekly July – September | files committed only when they change |
| Other weekly and monthly workflows (California campaign, constitution, Form 700, government money, history, local money, nonprofits, state officials, company taxes, state votes monthly) | weekly or less | as before | — |

**Sources that answer "has it changed?" themselves.** ETag or Last-Modified (a 304 when nothing changed): senate.gov's roll call vote lists, gov.ca.gov's executive order feed (WordPress), and ThePillory's own data files on Cloudflare Pages (`data/*.json`). A count or "updated since" instead: Congress.gov (the list's `pagination.count`; `updateDate` for bills), the Federal Register (`count` and the newest document), Open States (`updated_since`), lda.gov and the FEC (each record's own refresh interval), the House Clerk's and Senate eFD's report lists (only reports not in D1). Not supported, so read on their schedule: whitehouse.gov's Cabinet page, CourtListener's search, the county's Tyler Meeting Manager list (each agenda PDF is still read once).

**Write only what changed.** Every load upserts with a `WHERE` that skips identical rows (`differs()` in `src/upsert.js`), and a set of rows that belongs to one record (a member's cycle of PACs, an official's disclosures, a meeting's items, a committee's donors) goes through `syncScope()`: it reads the scope's rows (a read costs a thousandth of a write) and writes only rows that are new, changed or gone. The GitHub loaders do the same in SQL with `tools/d1sql.py` (`upserts()`, `prune()`). No load deletes and re-inserts rows that didn't change. `setState()` writes nothing when the value is the same. Tested in `workers/sync/test/writes.test.mjs` (each load run twice: the second writes 0 rows) and `tools/test_d1sql.py`. Two writes remain on purpose: a step's "checked" stamp (`disclosure_checks`, `funding_progress`, …), which decides when it's read again, and a Form 700 statement's lines, written once per statement (or parser version), since those lines have no key of their own.

**Measuring it.** The accuracy audit's section 7 ("Sync cost by step") lists each step's rows read and written and AI calls over 30 days, what its runs reported, and the costliest query shapes (Actions → Accuracy audit → only `7`; read-only).

### What Cloudflare costs

**October 2026: $460.** Most of it was D1 rows written by the sync's page-summaries step. Every round (14 to 54 a day: 574 rebuilds from September 29 to October 29) it deleted and re-inserted all 78,720 rows of `bill_list`, a table with eight indexes, and replaced all 8,265 rows of `official_stats`. D1 bills each row written and each index entry it touches ($1.00 per million after 50 million a month), so each rebuild cost about 0.8 to 1.4 million row writes, roughly $400 or more over the month, though almost nothing had changed. Fixed: the build runs at most once an hour and an upsert writes only rows whose values changed (`src/summaries.js`). Smaller fixes at the same time: "Your reps' latest votes" (`recentFinalVotes()`) reads a bounded window of the newest final votes first (about 150,000–190,000 rows a visit before); `/votes/` reads its index in date order (`votes_type_date_id`, migration 0046; 310,000 rows a visit before) and is edge-cached without saved districts; and `_routes.json` keeps static files (`/assets/*`, `/data/*`, icons, `robots.txt`) from running a Function, since every Functions request is billed as a Workers request.

**November 2026: the schedule audit.** Over the 12 days measured (usage_steps), the sync ran about 22 rounds a day and every step ran again in every round: 716 million rows read and 75 million written a month. Most of the writes (65 million) were `lobbying-contributions`' old `INSERT OR REPLACE`, already fixed by then; most of the reads were `house-votes` and `senate-votes` looking up the vote IDs they had with `id LIKE 'us-house-119-1-%'`, which can't use the primary key (SQLite's `LIKE` ignores case) and read every vote in the table, every state's, about 450,000 rows a call. Now: each step runs once a run and only when it's due ("How often each source updates"), the lookups read a key range, and every load writes only what changed; estimated 55 million rows read and 2 million written a month. AI calls don't change: they're made only for new items.

**Rates** (Workers Paid, as Cloudflare publishes them, October 2026; `PRICES` in `src/usage/cloudflare.js`): the $5 subscription; Workers and Pages Functions requests 10 million a month included, then $0.30 per million; CPU 30 million ms, then $0.02 per million ms; D1 rows read 25 billion, then $0.001 per million; D1 rows written 50 million, then $1.00 per million; D1 storage 5 GB, then $0.75 per GB-month; Durable Object requests 1 million, then $0.15 per million, and duration 400,000 GB-s, then $12.50 per million GB-s (128 MB while active); R2 storage 10 GB, then $0.015 per GB-month, Class A operations 1 million, then $4.50 per million, Class B 10 million, then $0.36 per million; Workers AI 10,000 neurons a day, then $0.011 per 1,000. A row written costs a thousand times a row read: look at writes first.

**What's counted, and where** (migration 0046; counts only, never an address, a URL's query string or a bound value):

| What | Where it's counted | Table |
|---|---|---|
| D1 rows each page reads and writes, by route pattern (`/reps/:id/`) and kind of visitor (person, likely bot, verified bot) | `functions/_middleware.js` starts a tally, `guard()` hands the page a metered `env.DB` (`functions/_lib/usage.js`, `src/usage/meter.js`); totals are kept per server process and written in one batch every 5 minutes or 500 requests, so they're a floor | `usage_routes` |
| D1 rows each sync step reads and writes | `runSync()` meters each step's `env.DB` | `usage_steps` |
| The most expensive queries: the SQL's shape (literals replaced with `?`), never its values | both of the above (a page's queries over 1,000 rows per batch, a step's over 10,000) | `usage_queries` |
| The account's whole usage by day: D1, Workers and Pages Functions requests and CPU, Durable Objects, R2, Workers AI | the sync's last step, `usage-check`, from Cloudflare's GraphQL Analytics API | `usage_daily` |

Visitor kinds: "verified bot" is Cloudflare's verified bot signal (`request.cf.botManagement.verifiedBot` or `verifiedBotCategory`); "likely bot" is a bot score under 30 where Cloudflare gives one (Bot Management), or a user agent that says it's automated (a crawler, a script, an SEO tool), or none; everyone else is "person". Nothing but the label is kept.

**The token.** The GraphQL numbers need an API token with **Account Analytics Read** (the deploy token doesn't have it). Create one in the Cloudflare dashboard (My Profile → API Tokens → Create Token → Custom token → Permissions: Account → Account Analytics → Read; Account Resources: this account), then add it to the sync Worker as a secret named `CF_ANALYTICS_TOKEN`, and the account ID as `CF_ACCOUNT_ID` (Workers & Pages → pillory-sync → Settings → Variables and Secrets). Never put either in the repo. Without them the usage-check step and `/admin/usage/` use ThePillory's own D1 counts only, and say so. For a one-off report in GitHub Actions, add the same token as the repository secret `CF_ANALYTICS_TOKEN` and run the "Cloudflare usage report" workflow (`tools/cf_usage.mjs`: the last 30 days by day, by script and database, priced).

**The alert.** Once a day the usage-check step projects the month (the days so far, scaled to the month's length; Cloudflare's own month starts on the subscription's renewal day) and sends one email through `ALERT_EMAIL` when the projection passes `USAGE_ALERT_DOLLARS` (a var, default 150) or the latest full day cost more than 3 times the 7 days before (and at least $1). The email says which lines jumped, and the pages, sync steps and queries that read and wrote the most that day. At most one a day.

**The page.** `/admin/usage/` (Cloudflare Access, like `/admin/health/`): this month so far and projected, line by line; the last 35 days by day; who the requests come from; the routes, sync steps and queries that read and write the most; and the AI cost from `ai_usage` beside it, labeled "Billed by Anthropic, not Cloudflare".

To measure one page's queries against production without changing anything: the "Time pages" workflow (`tools/time_page.mjs`, read-only), which now prints each page's total rows read.

### What the AI steps cost

Every Anthropic API call the Worker makes (the analyses and their reviews and fixes, agenda summaries, topics, plain summaries, promises and excerpts, scanned trade reports) goes through `structuredCall()` in `src/analysis/claude.js` (agenda summaries through their own call in `src/analysis/agenda.js`), and each answered call is added to `ai_usage` (migration 0045, `src/ai-usage.js`): one row per day, step and model with calls, input, output and cache tokens, and dollars at the list price. The step is the sync step running (`setStep()` in `src/index.js`), and the analysis round's parts by name (`analysis-relevance`, `analysis-review-backlog`, `analysis-resolve`, `analysis-bills`, `analysis-orders`, `analysis-measures`, `agenda-watch`, `topics`). The accuracy audit's section 6 lists the last 14 days by day and step, each step's 14-day total, and the scanned net worth reports read in GitHub Actions (`networth_scans.cost_cents`). A call that fails before answering (a credit balance at zero, a rate limit) costs nothing and isn't counted.

The daily limits (`*_DAILY`) are ceilings: a step that finds nothing new makes no AI call. Two recurring costs are trimmed: officials' "In their own words" excerpts are picked again only when the quote is no longer on the page (none found: after 90 days), and candidates' campaign sites aren't searched after `CANDIDATE_PLATFORMS_UNTIL` (Election Day).

## Passage without a recorded vote

Some bills pass by voice vote or unanimous consent, so no member's position is recorded. The `bill-passages` step (`src/passages/`, migration 0050) reads each changed bill's Congress.gov actions (types H.R., S., H.J.Res., S.J.Res.; bills still only introduced or referred are skipped) and keeps a chamber's passage in `bill_passages` only when its latest passage action (Library of Congress code 8000 for the House, 17000 for the Senate) says "by voice vote", "by unanimous consent" or "without objection" and names no roll call, record vote or yeas and nays (a vitiated passage is skipped). Nothing is ever inferred: no member gets a position. For those bills it also keeps what is on record: the rules the actions name (`bill_rules`, so the rule's recorded votes show), cosponsors with their dates (`bill_cosponsors`), Congress.gov's related bills in its own words (`bill_related`, "Procedurally related" alone left out), and the committee report's sentences stating a committee vote with a date, quoted (`committee_votes`). It scans the current Congress's bill list oldest change first and saves where it stopped (`sync_state` `passages_federal_<congress>`), so the first runs backfill the whole Congress a little each day. Each passage on or after `ANALYSIS_SINCE` gets one analysis request (requested by "sync: passed without a recorded vote"), the same pipeline as every bill.

`bill_list` counts the passage date as the bill's latest action (`passage_method`, `passage_chamber`, `passage_date`), so these bills appear on Laws, This week and the weekly email with "Members' individual votes were not recorded."

**Discharge petitions** (`discharge-petitions`, `src/passages/petitions.js`): the House Clerk's list (`clerk.house.gov/DischargePetition/DischargePetitions?CongressNum=`) for the current Congress, each petition's bill and the rule it would discharge, and each petition's signers with their dates (`discharge_signatures`; a signer is linked to an official only by bioguide ID). The bill page lists them under "Discharge petition": "Signed the discharge petition to force a vote".

Check what was loaded with the accuracy audit's sections 10 and 11.

## /status and a busy database

The sync Worker's `/status` never counts the big tables: counting `votes`, `vote_positions`, `state_positions`, `bills` and `bill_list` on every load overloaded D1 while a run was going ("D1 DB is overloaded. Requests queued for too long.", Nov 14, 2026). The sync records those counts in `status_counts` at the start of a round, at most every 6 hours (`countsDue()`, `COUNTS_EVERY_HOURS`) (name, value, as_of; migration 0051, `recordStatusCounts()` in `src/status.js`), and `/status` reads only that table (`counts_as_of`), the current analyses by the `bill_analyses_current_review` index and the last 30 `sync_log` rows by its key, without retries. If D1 is still busy, `/status` answers with what it read and `note`: "The database is busy with the sync; try again in a minute." `test/status.test.mjs` checks that `/status` never counts or reads those tables and that its queries use the index (EXPLAIN QUERY PLAN).

"D1 DB is overloaded. Too many resources consumed within a 10 second window." is different: one query costs too much, and it fails the same way however long the sync waits, so it isn't retried (`TOO_HEAVY` in `src/d1retry.js`); the query has to change. The sync's own D1 calls retry a busy-queue "overloaded" error ("Requests queued for too long") with a longer backoff than other temporary errors (`OVERLOAD_RETRY` in `src/d1retry.js`: 8 tries, 2 to 30 seconds apart, about 2 minutes). Still overloaded after that, the step is logged "partial: temporary error" and tried again in a later round (`isTemporary()` in `src/util.js`), not failed for the day; an overload outside a step (logging, the run's own state) pauses the run for `TEMPORARY_RETRY_MS` and tries the round again instead of ending it.

**A round ends well inside Cloudflare's 15-minute limit for one alarm.** Each round stops starting requests after 10 minutes (`ROUND_MS`), leaving room for a request under way, D1's overload retries (about 2 minutes) and scheduling the next round. Nothing heavy runs at a round's end. From about November 21 to 28, 2026, the rounds ran to 12 minutes and then counted the big tables, so the alarm was stopped before it could schedule the next round: every run ended after its first round or two, and the analysis, topics and agenda summary steps, which come after the sync rounds, never ran. The counts now run at a round's start, and `test/status.test.mjs` checks that nothing counts at the end.

## How the pages stay fast

The pages never compute from the full `votes` and `vote_positions` tables on a visit (millions of rows: every member's position on every vote). That's what crashed the Laws page in October 2026 (Cloudflare error 1101): each visit grouped every bill against every position, twice. Instead:

- **Precomputed during the sync** (rebuild any time with `/summaries?token=<SYNC_TOKEN>`; `/status` shows `laws_page_bills`): the Laws list, the hub's Happening now and the California state page read `bill_list`; vote counts on the Reps lists and rep pages read `official_stats`. Before the first build (no table yet, or the empty table migration 0010 creates), the Laws page lists bills from the `votes` table alone (no counts or totals, not cached), Happening now and the California page use their lighter queries on the votes table, and vote counts are left out, rather than computing them from every position on a visit.
- **Start from the few rows a page needs.** "Your reps' latest votes" (`recentFinalVotes()`, on `/calaveras/`, `/briefing/`, county and district pages and `/votes/`) starts from the officials' own positions (`vote_positions` by official, `state_positions` by member through `(member_k, vote_k)`). On October 26, 2026 the old form, which walked every final vote in the country and checked each for those officials, read 12.7 million rows and took 21–28 seconds per page once other states' votes had loaded, and a few visits at once reset D1 ("exceeded its CPU time limit") for every page. The new form reads about 150,000 rows in under half a second.
- **A 3-second budget per section** (`SECTION_BUDGET_MS` in `functions/_lib/render.js`): a section slower than that counts as failed, so the rest of the page shows, with "This section is loading slowly or couldn't load right now", and the page isn't cached.
- **Timing a slow page:** Actions → "Time pages" runs the pages' own code against production, read-only (`tools/time_page.mjs`: only SELECT, WITH and EXPLAIN go through), and lists every query with its time and rows read, slowest first.
- **Indexes** for the queries the pages use: `bill_list` by level and date, and `votes (bill_id, vote_type, vote_date)` for a bill's votes.
- **Paging:** the Laws list shows 20 bills per level, then "Load more" (a plain link to the next 20, `?level=federal&offset=20`; with JavaScript, they're added in place).
- **Edge cache:** pages that are the same for every visitor are kept at Cloudflare's edge for 5 minutes (`edgeCached` in `functions/_lib/render.js`): Laws, rep pages, the map, state, county and district pages, and the hub and Reps list for visitors without saved districts. Pages built from a visitor's districts are never stored at the edge.
- **One section at a time:** each section of a data-heavy page loads on its own (`loadSection`). If one can't load, it shows "Couldn't load this section right now" and the rest of the page still shows; that page isn't cached. If a whole page fails, the site's own error page shows (`guard`), not Cloudflare's. Failures are logged in the Pages Functions logs as `section "…" failed`.


### Crawlers (October 2026)

A crawler (mostly from OVH addresses in France) fetched `/awards/?name=…` about 2,200 times in a day: every organization line on every rep and bill page links to its own awards address, and each name not looked up yet used to write a row to `federal_awards_wanted` and be served uncached. Every list's filter and "Load more" links make more addresses the same way. Now:

- **Unknown addresses stop before D1** (`functions/_lib/crawl.js`, run by `functions/_middleware.js` on every page but `/admin/`): only the query parameters the site's own links and forms use (`KNOWN`), each once, at most 8, values up to 300 characters; `offset` up to `MAX_OFFSET` (1,250) and `page` up to `MAX_PAGE` (50). Anything else gets a short plain-text 400. Tracking tags (`utm_*`, `fbclid`, …) are dropped with a 301. Files (`/assets/pillory.css?v=53`) pass untouched. **A new query parameter on a page must be added to `KNOWN`**, or its links get a 400.
- **Crawlers are told to stay out:** `robots.txt` disallows every address with a query string (`Disallow: /*?`) and `/admin/`, `/api/`, `/saved/`. Commercial SEO crawlers (SemrushBot, AhrefsBot, MJ12bot, DotBot, BLEXBot, DataForSeoBot, serpstatbot, Barkrowler) are asked to skip the whole site; search engines (Googlebot, Bingbot and the rest) follow the general rules. Pages with a query string get `<meta name="robots" content="noindex, nofollow">` and the same `X-Robots-Tag` header; every link to an address with a query string gets `rel="nofollow"`; a "Load more" or "Older" link past the cap becomes "That's as far as this list goes here."
- **Finished pages are kept at the edge:** the middleware's archived-copy links read D1 (`linkInfo()`), on every page, even ones `edgeCached` already kept. A response marked `public, max-age=N` (the same for everyone) is now kept finished for N seconds and served without running the page or the query. Pages that read cookies are `private` and never kept.
- **`/awards/`** answers from the edge for five minutes, "not looked up yet" included, and adds a name to the lookup queue only when a visitor clicked through from one of the site's pages (`Sec-Fetch-Site: same-origin`, or a same-site `Referer`): every organization the site names is looked up monthly anyway.
- A rate-limiting rule in Cloudflare's dashboard (Security → WAF → Rate limiting rules) caps requests per address; it's set there, not in the repo.

## Entering county officials

See `data/README.md`. In short: fill in `name`, `source_url` and `last_verified` for each supervisor in `data/county-officials.json`, then merge. The next sync loads them. Entries missing a required field are skipped, and the log says why.

## Verifying what was loaded

After the first run, open `/reps/` on the site. Every official has an **Official source** link and a "Last verified" date. To see the raw rows, go to D1 → `pillory` → Console and run:

```sql
SELECT name, office, district, party, source_url, last_verified FROM officials WHERE active = 1;
```

## Linking issues to bills

`issue_bill_links` exists but nothing fills it automatically. A link is shown only when its status is `approved`. To add one by hand (D1 console):

```sql
INSERT INTO issue_bill_links (issue_slug, bill_id, reason, source_url)
VALUES ('public-comment-limit', 'us-119-hr-10', 'Why this bill relates to the issue', 'https://www.congress.gov/…');
-- then, after review:
UPDATE issue_bill_links SET status = 'approved', approved_by = 'Your name', approved_at = datetime('now') WHERE id = 1;
```

## Local testing (optional, needs Node)

`workers/sync/test/run-local.sh` starts a fixture server with **fake** API responses, runs the Worker against a local D1, then serves the site with Pages Functions at `http://localhost:8790`. It never touches real APIs or the real database.

## Visitors' districts and the ZIP data

The site's lookup (`/api/districts`, a Pages Function) doesn't touch D1 or the Worker. A street address goes to the U.S. Census Geocoder (vintage `ACS2025_Current`: 119th Congress districts and 2024 state legislative districts); a ZIP code is looked up in `data/zip/`. Neither is stored or logged; only district IDs go back to the visitor's browser.

`data/zip/` and `data/counties.json` are built by `tools/build_zip_districts.py` from Census block files (ZIP code areas, 119th Congress districts, 2024 California legislative districts). It downloads about 1.4 GB, so it runs in GitHub Actions: Actions → **Refresh ZIP district data** → Run workflow; the workflow commits the result. Every workflow that commits data does it through `tools/commit_data.sh` (pull --rebase, then push, up to 3 tries with a short wait), and they share one concurrency group, `data-commit`, so two never commit at the same moment; a run queued behind another waits (GitHub keeps one waiting run per group, so a third arriving meanwhile replaces the waiting one). When the 120th Congress starts (January 2027): point the script at the 120th Congress district files, rerun the workflow, and set the Pages variable `CENSUS_VINTAGE` to the geocoder vintage whose layer is "120th Congressional Districts".

## The county waitlist

"Bring ThePillory to your county" on the hub posts to `/api/waitlist`, which stores the county and email in the `waitlist` table (migration 0005), after Turnstile and a per-visitor daily limit (`waitlist_attempts`, a daily-rotating hash, never the address). The hub shows only the totals. Counts by county are at `/admin/waitlist/` (behind Cloudflare Access). To export the emails for a county's launch, run in the D1 console:

```sql
SELECT email FROM waitlist WHERE county_fips = '06009';
```

## Source health

Government sites move, change format and disappear. The last steps of every sync watch for that and keep copies (`workers/sync/src/health/`, migration 0034). The list of sources is `src/health/sources.js`. Each source names its sync steps or GitHub workflow, how often it should update, its rows in D1, and what to spot-check.

- **`source-health`**, once a day. For every source:
  - **Did it run?** The last successful pull, from `sync_log` or the workflow's last runs on GitHub (`GITHUB_TOKEN` is needed only if the repository is private).
  - **Is it fresh?** The newest record's own date against `freshDays`. Congress's votes aren't flagged during a recess: August, the new year, and an election year's October.
  - **Did the shape change?** Zero rows; under half the usual count (the median of the last week); a 403, 404 or 410 in a step's error, or a loading workflow's note that the source refused it (`source_refused_<id>` in `sync_state`, yellow; earmarks write one); recent rows missing fields they always have.
  - **Is it still accurate?** `HEALTH_SPOT_CHECKS` (5) random records are re-fetched from their `source_url` and checked to still contain what's stored, such as a vote's question or an order's title. A refusal or a document that isn't text doesn't count against a source.
  - **Links.** `LINK_CHECKS_DAILY` (100) random stored source links are checked: HEAD, then GET when HEAD isn't allowed. A link is called gone after two checks in a row (404, 410, no such host).
  - **Status.** Red, yellow, green, or unknown (not set up yet). Written to `source_health`.
  - **Email.** Sent to `ALERT_TO` only when a source is yellow or red, at most once a day (`health_alerts`), listing what failed and since when.
- **`archive-sources`.** New source links are sent to the Internet Archive's Save Page Now, `ARCHIVE_DAILY` (100) a day, `ARCHIVE_INTERVAL_MS` (6 s) apart. An existing Wayback copy is used when there is one.
- **`source-copies`.** ThePillory's own copy of key documents goes into the R2 bucket bound as `SOURCES`, `SOURCE_COPIES_DAILY` (50) a day, up to `SOURCE_COPY_MAX_MB` (30) each. Each copy is stored with its source URL and download date. The documents: OGE financial disclosures, stock trade reports, county agendas, earmark tables, and gift travel reports.

Each step stops at its daily cap and at the round's request budget, so none of them crowds out the regular sync.

**The completeness check** (`coverage-gaps`, `workers/sync/src/coverage/gaps.js`, migration 0057): every official's facts that exist at the source but aren't on the site, weekly (`src/cadence.js`), after the money and disclosure steps and before the page summaries. The same rules for everyone:
- **Money.** An FEC or Cal-Access committee tied to the official (`official_committees`, `state_campaign_committees` with `state_campaign_totals` in the period) with receipts in the period, but no money line on their page (the FEC's: `raisedParts()` adds up to nothing, joint fundraising committees never counted; California's: no `state_money_cycles` total); or a federal official never read for committees (`funding_progress.committees_at IS NULL`). Why: the `federal-funding` step's last message, or that the California file has no total.
- **Net worth.** An annual report listed for the official (House Clerk, Senate eFD, OGE 278e, the justices' reports) newer than the latest one read: one row per official, the newest such report, with its status ("Scanned report…", "Filed on paper", "Released only on request").
- **Trades.** Scanned 278-T reports waiting to be read (`trade_scans` pending), held for a person (disagree), or published with rows held (`unread_rows`), each with its row count. House and Senate PTRs have no person's queue and aren't listed.
- **Requests.** OGE reports of current officials released only on request (`networth_reports.status = 'request'`, `requestGaps()`): one row each, linked to OGE's Form 201 request page, saying to upload the copy received on `/admin/review/networth/`.
- **Steps.** Any data step (not `page-summaries`, `source-health`, `archive-sources`, `source-copies`, `usage-check` or this one) with no "ok" in `sync_log` for 8 days or more (`STALE_DAYS`), unless its latest run is a skip that says it's current ("not due", "complete", "up to date"); a skip for a key not set counts. With its last message.

It writes `coverage_gaps` (fact, official, item, name, listing group, what's missing, why, since when (the record's own date where it has one, else the first week it was seen), row count, source link) through `syncScope()`: only changed rows; a gap that's fixed is removed (prune), never delete-and-reinsert. Read-only on the sources: indexed queries on the small tables above, `sync_log` by step (`sync_log_step`), never a count of the big tables (`votes`, `vote_positions`, `state_positions`, `bills`, `bill_list`). In weeks with anything missing, one email to `ALERT_TO` (the `ALERT_EMAIL` binding) with the counts by fact and the start of the list. **Admin only:** `/admin/health/` shows it first, under "Missing from the site" (`#missing`): counts first, then the list, the President, Vice President and Cabinet first, then Congress, then California, then the justices and the steps. No public page names an official as missing anything.

**On the site:**
- **Source links.** `functions/_middleware.js` (with `functions/_lib/source-links.js`) adds "Archived copy ↗" beside each source link that has one. When the original is gone, the page leads with the archived copy, or "Saved copy ↗" (`/saved/<hash>`), and keeps the original linked beside it.
- **`/admin/health/`** (behind Cloudflare Access) shows "Missing from the site" (the completeness check above), then every source with what failed and 30 days of history, plus the dead links and their copies.
- **`/about/data-status/`** (public, linked from the Methodology page) shows each source, what it provides, and when it last updated. It has no error details. Above it, the coverage counts the completeness check records (`coverageCounts()`, sync_state `coverage_counts`, from small tables only, never naming anyone): "Campaign money: N of M officials loaded", "Net worth: N of M officials with a report read", "Being read: N scanned reports", with the date counted; the weekly `ALERT_TO` email carries the same lines.

**One-time setup (Cloudflare dashboard).** Do steps 1 and 2 before the change that adds the bindings to `wrangler.toml` is deployed, or the Worker's deploy fails.

1. **R2 bucket.**
   - Go to R2 Object Storage → Create bucket.
   - Name it `pillory-sources`, leave the location on Automatic, and create it.
   - If R2 asks you to turn it on, add a payment method; nothing is charged within the free tier.
2. **Alert email.**
   - Go to the thepillory.co zone → Email → Email Routing.
   - Turn it on, and accept the DNS records it adds.
   - Under Destination addresses, add the alert address and click the link in the verification email it sends.
3. **Pages binding, for "Saved copy" links.**
   - Go to Workers & Pages → thepillory-web → Settings → Bindings → Add → R2 bucket.
   - Set the variable name to `SOURCES` and the bucket to `pillory-sources`.
   - Do this for Production and Preview, then redeploy (or wait for the next merge).

**Cost.** R2's free tier is 10 GB of storage, 1 million writes and 10 million reads a month, and downloads are free.
- 50 documents a day at a few hundred KB each is about 5 to 6 GB a year, so the first year is very likely free.
- After that, storage is $0.015 per GB a month: 20 GB is about $0.15 a month.
- Email Routing and the Internet Archive are free.
