# Loopy status

The public status page for Loopy, served at **https://status.tryloopy.app**.

It runs on GitHub: a GitHub Actions workflow checks every component every five minutes, keeps the
history on this repository's `data` branch, and publishes a static page with GitHub Pages. A small
Cloudflare Worker starts the workflow on time (`cron/`), since GitHub's own schedule is unreliable. None of
it runs on Breezy's Kubernetes cluster, where Loopy itself runs, so the page stays up when Loopy is down.

## What it checks

| Component | Check | Down when |
|-|-|-|
| Loopy app and API | `GET https://tryloopy.app/healthz` answers `{"ok":true}` | No 200, the wrong body, or no answer in 15 s |
| Code reviews | `GET https://tryloopy.app/api/status`, field `reviews` | `failing`; `degraded` shows as degraded |
| Mac app connections | the same answer, field `macs` | never down; `none` shows as degraded |
| Website | `GET https://tryloopy.app/` | No 200 or no answer |
| Documentation | `GET https://docs.tryloopy.app/` | No 200 or no answer |
| Mac app downloads | `HEAD` of the latest Mac disk image on `downloads.tryloopy.app` | No 200 or no answer |

A URL check that fails is retried once after five seconds. A component shows as degraded after its first
failed run and as down after two in a row (`downAfterFailures` in `config.json`), so a single blip never
opens an incident. A response slower than five seconds counts as degraded.

`/api/status` is Loopy's own aggregate: it says only `ok`, `idle`, `degraded` or `failing` for the share
of reviews that failed in the last hour, and `connected` or `none` for Macs. It publishes no counts,
organization names, repository names or error text. When Loopy is unreachable these two components show
"No data" rather than a second outage, and "No data" is left out of uptime.

## Uptime and history

Each run adds the time since the previous run to the component's current status for that UTC day
(`data/daily.json`). Uptime is the share of measured time a component was not down; degraded time counts
as up. Ninety days are kept. The page also shows each component's response time over the last 24 hours.

## Incidents

- **Automatic.** When a component goes down the workflow opens an issue labelled `incident`, `auto` and
  `component:<id>`, and closes it with a comment once checks pass again.
- **Written by the team.** Comment on an automatic issue to post an update, or open an issue from the
  *Incident* template for anything the checks cannot see (for example, one harness failing reviews).
  Closing the issue marks the incident resolved.

Only issues and comments from members and collaborators of `loopyreviews` reach the page; anyone else's
are ignored, since anyone can open an issue on a public repository. Write for customers: no organization
names, repository names or error text.

## Files

| Path | What |
|-|-|
| `config.json` | Components and their checks |
| `scripts/check.mjs` | Runs the checks and updates the history and incidents |
| `scripts/build.mjs` | Builds `site/index.html` and `site/status.json` |
| `assets/` | Stylesheet, Loopy's icon and the Satoshi font |
| `.github/workflows/status.yml` | Every five minutes: check, save history, build, deploy |
| `cron/` | The Cloudflare Worker that starts the workflow every five minutes |

Both scripts are plain Node 22 with no dependencies. To try them locally:

```bash
node scripts/check.mjs data && node scripts/build.mjs data site && open site/index.html
```

Set `GITHUB_REPOSITORY=loopyreviews/status` to include the repository's incident issues in a local build.

## Setup (once)

1. Repository settings → Pages → Source: **GitHub Actions**. Custom domain: `status.tryloopy.app`, then
   **Enforce HTTPS** once the certificate is issued.
2. Cloudflare, zone `tryloopy.app`: `CNAME status → loopyreviews.github.io`, **DNS only** (grey cloud), so
   GitHub can issue the certificate.
3. Optionally verify `tryloopy.app` for the organization (Settings → Pages → Verified domains), so no
   other account can claim the subdomain.
4. Run the workflow once by hand (Actions → status → Run workflow).
5. The cron Worker, `loopy-status-cron` in the same Cloudflare account: the code in `cron/worker.js`, a
   cron trigger `*/5 * * * *`, no `workers.dev` route, and one secret, `GITHUB_TOKEN`. The token is a
   fine-grained personal access token with access to `loopyreviews/status` only and the single
   permission **Actions: read and write**; it can start and read this workflow and nothing else. When it
   expires, the Worker's logs show GitHub answering 401: make a new one and replace the secret.

## Limits

- GitHub runs scheduled workflows on a best-effort basis: a five-minute schedule usually fires every
  5 to 15 minutes, can skip runs when GitHub is busy, and on this repository did not fire at all in its
  first day. The Cloudflare Worker is what keeps the checks on time; the workflow's own schedule stays
  as a backup, and the `status` concurrency group keeps the two from running at once. Uptime is measured by elapsed time, so uneven
  runs do not skew it, and a gap over 15 minutes is not counted at all. The page shows a notice when its
  last check is more than 20 minutes old.
- GitHub turns off a schedule in a repository with no activity for 60 days. Each scheduled run turns its
  own workflow back on through the API to prevent that.
- Checks come from GitHub's US data centres, so a regional network problem elsewhere may not show.
