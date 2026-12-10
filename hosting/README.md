# Hosting Wayfinder per client (Cloudflare Workers for Platforms)

Each client gets its own copy of the tree test at its own web address, with its own Airtable
base. No client's tests, results or Airtable token can be reached from another client's site.
The GitHub Pages version (`index.html` + `tests/*.json` at the repo root) keeps working as before.

```
participants ─┐                       ┌─ client-acme  (Worker) ── KV, Queue ── Airtable base (Acme)
researchers ──┼─ dispatch Worker ─────┼─ client-beta  (Worker) ── KV, Queue ── Airtable base (Beta)
admin page ───┘  (routes by hostname) └─ …
```

| Piece | What it does |
| --- | --- |
| `client/` | The client Worker. Serves the page, published tests (`/tests/<slug>.json` from KV) and `POST /api/sessions` (scores, flags repeats, queues the write). Setup and Results reach Airtable through `/api/admin/airtable/*` with the Worker's own token, behind Cloudflare Access. Publishing is `POST /api/admin/publish`: no GitHub step. |
| `client/publish-core.mjs` | The publish checks and file building, shared with `scripts/publish-tests.mjs`. |
| `dispatch/` | The dispatch Worker: routes `<client>.<domain>` to `client-<client>` in the dispatch namespace, and serves the admin page on `ADMIN_HOST`. |
| `dispatch/admin.html` | Admin page: spin a client app up, pause/resume it, change who can sign in, rotate its Airtable token, update it to the latest code, delete it. |
| `scripts/build.mjs` | Copies `index.html` into `client/` and bundles the client Worker for the admin page to upload. |

There are no Durable Objects. KV holds published tests and answer keys. Each client has a
Queue that writes sessions to Airtable 10 at a time, one batch at a time, so a burst of
participants stays under Airtable's 5 requests a second per base. If the Queue can't be connected
to a client Worker, the admin page says so and that client writes each session straight to
Airtable instead.

## One-time setup (Cloudflare account owner)

1. **Workers for Platforms**: enable it on the account and create the namespace:
   `npx wrangler dispatch-namespace create tree-test`.
2. **Domain**: pick the pattern for client sites and set `HOST_PATTERN` in
   `dispatch/wrangler.jsonc`, plus the matching `routes` entry and `ADMIN_HOST`.
   - `{client}.tree-test.example.com` needs a proxied wildcard DNS record
     `*.tree-test` and an Advanced Certificate covering `*.tree-test.example.com`
     (Universal SSL only covers one level).
   - `{client}-treetest.example.com` works with Universal SSL and a `*` wildcard record.
3. **KV for the client list**: `npx wrangler kv namespace create tree-test-clients` and put the
   ID in `dispatch/wrangler.jsonc` (`CLIENTS`).
4. **Access for the admin page**: in Zero Trust, add a self-hosted Access application for
   `ADMIN_HOST` that allows only the admins. Copy its audience (AUD) tag into `ACCESS_AUD`, and the
   team domain (`<team>.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`.
5. **API token for the admin page**: an account API token with Workers Scripts: Edit,
   Workers KV Storage: Edit, Queues: Edit, and Access: Apps and Policies: Edit. Then
   `npx wrangler secret put CF_API_TOKEN -c dispatch/wrangler.jsonc`.
6. Set `CF_ACCOUNT_ID`, then from `hosting/`: `npm install && npm run deploy:dispatch`.

## Spinning up a client

1. In Airtable, duplicate the Wayfinder base for the client. In the copy, **turn off both
   automations** (*Save tree test session* and *Publish from Setup*): the client's Worker does
   both jobs. The Test URL / Admin URL / Invite link formulas still point at GitHub Pages; the
   hosted Setup screen builds the right links itself.
2. Create an Airtable personal access token with `data.records:read` and `data.records:write`
   on that base only.
3. On the admin page, fill in *Spin up a client app*: name, web address name, base ID, token, and
   the emails or email domains allowed into Setup and Results. It creates the client's KV, Queue
   (plus a dead-letter queue), Access app and Worker, in about 10 seconds.
4. Researchers open `https://<client site>/#setup`, sign in with their email, build a test and
   Go live. Participant links are `https://<client site>/?test=<slug>`.

**Pause** makes the client's links show "not available" at once and is undone by Resume.
**Delete** removes the Worker, KV, queues and Access app; the client's Airtable base is kept.
## Shipping changes (no Cloudflare access needed)

Merging a change to `index.html` or `hosting/` into `workers-for-platforms` or `main` runs the
**Deploy hosting** workflow (`.github/workflows/deploy-hosting.yml`): tests, then
`wrangler deploy` of the dispatch Worker with the client code bundled in. With
`AUTO_UPDATE_CLIENTS = "true"`, the dispatch Worker's cron trigger (every 5 minutes) moves every
active or paused client onto the new code, keeping its secrets. The admin page's
*Update N clients* button still works for doing it at once.

One-time setup, by someone with Cloudflare access, under the repo's Settings > Secrets and
variables > Actions:

| Secret | What |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | API token: Account > Workers Scripts Edit, Workers KV Storage Edit, Account Settings Read; Zone (reingold.dev) > Workers Routes Edit |
| `CLOUDFLARE_ACCOUNT_ID` | The account ID |
| `DISPATCH_WRANGLER_CONFIG` | The whole filled-in `dispatch/wrangler.jsonc` used for manual deploys (real KV ID, Access values, hostnames). It stays out of the public repo. |

`scripts/ci-config.mjs` turns that secret into `dispatch/wrangler.ci.json` (git-ignored), adds the
cron and `AUTO_UPDATE_CLIENTS` if missing, and refuses to deploy if any `REPLACE_ME` is left.
Without the secrets the workflow runs the tests and skips the deploy with a warning. To deploy by
hand instead: `npm run deploy:dispatch`.

## Development

```
cd hosting
npm install
npm test                 # unit tests (Node 22), including a check that publishing still
                         # writes the same files as the original script
npm run dev:client       # one client app at localhost:8787; put AIRTABLE_TOKEN=pat… and
                         # AIRTABLE_BASE_ID=app… for a test base in client/.dev.vars (git-ignored)
```

Keep client names, base IDs and tokens out of this repo: it is public. They belong in the
admin page, which stores them in KV and Worker secrets.
