# Runbook

## A. First-time setup (all free, no card)

1. **Cloudflare** — sign up, stay on Workers Free.
   ```bash
   pnpm install
   pnpm wrangler login
   pnpm wrangler d1 create cortex-journal      # paste database_id into wrangler.jsonc
   pnpm wrangler kv namespace create FLAGS     # paste id into wrangler.jsonc AND workers/sentinel/wrangler.jsonc
   pnpm db:migrate:remote
   ```
   Create an API token (template "Edit Cloudflare Workers" + D1 edit) → GitHub secret
   `CLOUDFLARE_API_TOKEN`; account id → `CLOUDFLARE_ACCOUNT_ID`.
2. **Alpaca**
   - Paper: dashboard → Reset → equity **$54** → generate new paper keys.
   - Live: fund **$54**, confirm crypto is enabled for your state, request options Level 0/1 only (options
     stay paper). Generate live keys.
3. **Discord**
   - Create a server with channels: `command-center`, `pulse-and-briefs`, `bull-vs-bear-court`,
     `live-executions`, `world-intel-stream`, `governor-and-evolution`, `alarms-and-watchdog`,
     `agent-terminal`.
   - Create app **Savant** (bot, `applications.commands`) → interactions URL
     `https://cortex.<subdomain>.workers.dev/discord/interactions`.
   - Create app **SENTINEL** → interactions URL `https://cortex-sentinel.<subdomain>.workers.dev/discord/interactions`.
   - Create a webhook in `alarms-and-watchdog` (sentinel alerts) and `governor-and-evolution` (Actions).
   - Enable Developer Mode, copy your user ID → `OPERATOR_DISCORD_ID`.
   - Copy channel IDs into `DISCORD_CHANNELS` in `wrangler.jsonc`:
     `{"command_center":"…","briefs":"…","court":"…","executions":"…","alarms":"…"}` (IDs are not secret).
   - Invite both bots to the server (scope `bot` + `applications.commands`, permission: Send Messages,
     Embed Links, Read Message History).
   - Register slash commands:
     ```bash
     DISCORD_APP_ID=… DISCORD_BOT_TOKEN=… SENTINEL_APP_ID=… SENTINEL_BOT_TOKEN=… pnpm discord:register
     ```
   - Set `CORTEX_HEALTH_URL` in `workers/sentinel/wrangler.jsonc` to `https://cortex.<subdomain>.workers.dev/health`.
4. **Free LLM keys** — Google AI Studio (Gemini), Groq, NVIDIA NIM (optional), OpenRouter (optional).
5. **Secrets**
   ```bash
   # cortex
   for s in ALPACA_PAPER_KEY_ID ALPACA_PAPER_SECRET ALPACA_LIVE_KEY_ID ALPACA_LIVE_SECRET \
            DISCORD_APP_ID DISCORD_PUBLIC_KEY DISCORD_BOT_TOKEN OPERATOR_DISCORD_ID \
            INGEST_HMAC_SECRET GEMINI_API_KEY GROQ_API_KEY NVIDIA_API_KEY OPENROUTER_API_KEY; do
     pnpm wrangler secret put $s; done
   # sentinel (its own copies — independence is the point)
   cd workers/sentinel && for s in ALPACA_PAPER_KEY_ID ALPACA_PAPER_SECRET ALPACA_LIVE_KEY_ID ALPACA_LIVE_SECRET \
            DISCORD_APP_ID DISCORD_PUBLIC_KEY OPERATOR_DISCORD_ID DISCORD_ALARM_WEBHOOK; do pnpm wrangler secret put $s; done
   ```
   GitHub secrets for Actions: `INGEST_HMAC_SECRET`, `DISCORD_GOVERNOR_WEBHOOK`, data keys (FRED, Finnhub).

## A2. What was set up on 2026-10-22 (re-run safely)
```bash
set -a; . ./.dev.vars; set +a      # DISCORD_BOT_TOKEN, DISCORD_APP_ID, DISCORD_GUILD_ID, Alpaca paper keys
pnpm discord:setup                 # category, channels, webhook → workers/sentinel/.dev.vars, guild commands
```
GitHub: secrets `SENTINEL_TICK_SECRET`, `INGEST_HMAC_SECRET`, `FMP_API_KEY`, `FRED_API_KEY`; variables
`SENTINEL_URL`, `CORTEX_URL`. Run a research batch now: `gh workflow run research -f job=crypto` (or `equity`, `world`).
EDGAR needs secret `SEC_USER_AGENT` = `"<name> <contact email>"` (SEC policy); without it the world job skips EDGAR.
Local dry run: `cd research && UPSTREAM_DIR=<checkout> uv run python -m cortex_research.run crypto --dry-run`.

**Batch dispatcher token (ADR-032).** GitHub drops most free scheduled runs, so the brain starts the batch jobs
itself once it has a token:
1. GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate.
2. Repository access: **Only select repositories** → `x-TheFox/Cortex-54`. Permissions → Repository →
   **Actions: Read and write** (Metadata: read is added automatically). Nothing else. Expiry: up to 1 year.
3. `pnpm wrangler secret put GH_DISPATCH_TOKEN` and paste it. The next pulse dispatches; each run appears in
   Actions as `research <job>` and in the journal as `DISPATCH`. Revoke the token to fall back to GitHub's crons.

**Web terminal (ADR-034).** Run `/terminal` in Discord; open the link it returns (single use, 10 min). The session
lasts 12 h. Rotate `WEB_SESSION_SECRET` (`openssl rand -hex 32 | pnpm wrangler secret put WEB_SESSION_SECRET`) to
sign everyone out.

## B. Daily operator glance (Discord)
- `command-center`: rung, dial, breaker band, budget mode, last pulse age.
- `alarms-and-watchdog` should be quiet. Anything there is actionable.

## C. Incidents

| Symptom | Action |
|---|---|
| "missed heartbeat" from sentinel | check `cortex` logs (`wrangler tail`); broker stops protect positions; if >15 min, sentinel verifies stops |
| Budget mode REDUCE_ONLY | read which limit; usually waits until 00:00 UTC; investigate the spike |
| Reconciliation mismatch | system already REDUCE_ONLY; compare Alpaca dashboard vs `/status`; adopt or flatten orphan |
| RED breaker | everything flattened; fill the postmortem modal to unlock; Governor reviews next week |
| Anything feels wrong | `gh workflow run kill-switch -f action=kill -f reason="…"` (or Actions → kill-switch in the GitHub app) → cancels all orders and closes all positions on both accounts; `action=rearm` when resolved |
| Orphan position/order | entries blocked; close it in Alpaca or `/flatten`, then `/resume` |

Manual last resort: Alpaca dashboard → "Close all positions" + "Cancel all orders".

### Deploying (and the DEPLOY LAGGING alert, ADR-053)
CI's deploy job skips itself because the repo has no `CLOUDFLARE_API_TOKEN` secret, so merged code does not reach
Cloudflare by itself. After merging, run `pnpm deploy:cortex` (and `pnpm deploy:sentinel` if `workers/sentinel`
changed) from a machine logged in with `wrangler login`. If a merge is never deployed, the brain notices within ~2 h
(research batches carry `main`'s doctrine hash) and posts **DEPLOY LAGGING** to #alarms. To make CI deploy instead:
create a Cloudflare API token (template "Edit Cloudflare Workers", plus D1 edit) and add it with the account id as
GitHub secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

### Switching to a new paper account (fresh start, ADR-038)
1. Rotate `ALPACA_PAPER_KEY_ID` / `ALPACA_PAPER_SECRET` in: `pnpm wrangler secret put …` (cortex), the same with
   `-c workers/sentinel/wrangler.jsonc`, `gh secret set …`, and local `.dev.vars`.
2. With the new account flat, POST a signed `{"account":"PAPER"}` to `/admin/reset` (HMAC over `ts.body` with
   `INGEST_HMAC_SECRET`, headers `x-cortex-timestamp` and `x-cortex-signature: sha256=…`). It returns the broker
   equity and posts to #alarms; the 30-day clock restarts.

## D. Drills
- Weekly (paper): `gh workflow run kill-switch -f action=kill -f reason="drill"` (ADR-022), verify flat within
  2 pulses (the sentinel now re-flattens up to 5 times if anything stays open), then
  `gh workflow run kill-switch -f action=rearm`.
- Monthly: revoke paper keys to simulate auth failure; verify REDUCE_ONLY + alarm.

## E. If a provider suspends us (single points of failure)

Savant's customers run the robot on their own computers, so no provider outage can place, change or close a customer's
trade. What each provider can take away, and what to do:

| Provider | What depends on it | If it's suspended or down | What to do |
|---|---|---|---|
| **Cloudflare** | getsavant.pro (site Worker), api.getsavant.pro (licences), dl.getsavant.pro (downloads), hub.getsavant.pro, the DNS zone, the operator's own cloud brain and sentinel | New buyers can't download or activate. Installed apps keep trading on their current licence token (it works offline for up to 14 days), stops and exits never depend on it. The hub and support form go quiet; the forms fall back to the printed email. | Open a Cloudflare support case. Keep the 14-day offline window in mind: if it will run out, publish the status on the email list / Whop community and, if needed, raise the offline window with a fixed build. Keep a copy of every Worker's code (this repo) and a D1 export (`wrangler d1 export savant-hub --remote --output hub-YYYYMMDD.sql`, monthly) so they can be redeployed to a new account. |
| **Whop** | checkout, licence keys, refunds, the customer account page | No new sales or refunds; licence refresh fails, so installed apps keep their current token up to 14 days, then hold new entries (stops and exits keep running). | Contact Whop support; tell customers by email (Whop's member list export). Until resolved, licences can be issued by hand with `pnpm cortex license install FILE` files signed by the publisher key (`~/.cortex-publisher/`). |
| **GitHub** | the private source repository, CI and release builds, the binary-only releases repo that the downloads Worker streams from | No new releases; if the releases repo is unavailable, downloads fail (installed apps are unaffected; updates pause). | Keep a local clone and a copy of the last release's installers and `latest.json`. The downloads Worker can point at another store by changing `assetUrl` (one line) and `RELEASES_REPO`. |
| **Domain registrar** | getsavant.pro, edencorp.org | Site, licence server and downloads unreachable by name. | Keep auto-renew on and the registrar login in the password manager. |
| **Alpaca** (the customer's broker) | the customer's own account | The robot fails closed: reduce-only until the broker answers (constitution rule 6). | Nothing on our side; the app says so. |

Keep the publisher's long-lived secrets (licence signing key, updater minisign key, Whop API key, Cloudflare token)
in the password manager, not only on this Mac.

## F. Rolling back a release

Before every release, note the rollback points in the release PR: the `origin/main` tag, each Worker's current version
(`wrangler deployments list -c <config>`), and the site deployment.

- **App release:** clients never downgrade, so a bad release is fixed forward: publish a new patch version. To stop a
  bad update spreading, delete its `latest.json` from the releases repo (installed apps keep the version they have).
- **Workers** (`cortex`, `sentinel`, `savant-license`, `savant-hub`, `savant-downloads`, `savant-site`):
  `wrangler rollback <version-id> -c <config>`.
- **Hub D1:** migrations only add tables and columns; export before migrating
  (`wrangler d1 export savant-hub --remote --output …`) and restore from that file if needed.
- **Site:** `wrangler rollback` on `savant-site`, or point getsavant.pro back at the Vercel project (ADR-121).
- **Engine defaults:** revert the doctrine commit; each engine ADR (ADR-105 onward) has its own rollback line.
