# Wayfinder tree test: notes for Claude

One static page (`index.html`) runs every tree test. A test's link is
`https://reingold-org.github.io/tree-test/?test=<slug>`; with no `?test=` the page
loads `demo`. The page loads `tests/<slug>.json`, which is built from Airtable. Don't edit
`tests/*.json` by hand.

Airtable base: **Wayfinder Tree Test Results** (`appIT5nBvbDXS8Qzj`), Reingold DX workspace.
People follow its **How to** table; this file is the same process for an agent.

| Table | ID | What it holds |
| --- | --- | --- |
| Tests | `tblGueFjb2sIQUIB4` | Slug, Status (Draft/Live/Closed), title, intro, thank-you, Screen-out message, Tree, Utility links, Repeat protection, Panel ID parameter, Shuffle task order; formulas Test URL, Admin code, Admin URL |
| Tasks | `tbl5DuZiZ9nv7Yv8a` | Linked Test, Order, Task wording, Correct answers (one `A > B > C` path per line), Team notes |
| Invites | `tblkA0T2iJHifghoL` | Linked Test, Invitee; formulas Token, Invite link |
| Screener | `tblzTTrs13RCEzCJq` | Participant questions: linked Test, Order, Section (Qualifying / About you / After the tasks), Question, Answer type (Pick one / Pick any / Short answer), Options and Screen out (one per line) |
| Sessions | `tbllB9ejvuV3RnGCP` | Written only by the automation "Save tree test session (multi-test)" (`wflILgYD9iMNlX323`) |
| How to | `tbldN0VNtHAOsAILI` | Human directions |

The automation's script is kept in `airtable/save-session.js` for reference; the live copy is
in Airtable. It links the session to its test and invite, scores answers against Tasks, and
flags repeats (same browser ID, invite token or panel ID on the same test). It never rejects.

## Publishing a test ("publish the X tree test", "generate the link for X")

1. Read the test record, its Tasks, its Screener questions and (for Invite tokens) its Invites with the Airtable
   connector. Confirm with the user before changing Status.
2. Write a dump of **all** Tests, Tasks, Invites and Screener records, outside the repo:
   `{"tests":[{id, fields}], "tasks":[...], "invites":[...], "screener":[...]}`, using field names, linked
   fields as arrays of record IDs and select fields as their option names.
3. From the repo root run `node scripts/publish-tests.mjs --from <dump.json>`. It refuses to
   publish if anything is wrong (bad slug, a correct answer that isn't a leaf page in the
   Tree, no invites for a token test, etc.) and prints why: pass that on in plain words.
   On success it writes `tests/<slug>.json` for every Live/Closed test and removes the rest.
4. Commit only `tests/` on a new branch and open a pull request. The user merges it; Pages
   updates in a minute or two. People normally publish from Setup instead: Go live / Publish
   ticks *Publish requested* on the Tests record, the Airtable automation *Publish from Setup*
   (`wfloSn69q4btCWByT`, secret `GITHUB_TOKEN`) dispatches the "Publish tests from Airtable"
   workflow with the record ID, and the workflow commits `tests/` to main and sets *Publish
   status* / *Last published* (it needs the `AIRTABLE_TOKEN` repo secret with read and write).
5. Give the user the Test URL (or say to mail-merge the Invites' Invite link column) and the
   Admin URL for their own trial run.

## Rules
- Correct answers never go into the repo. The admin code and invite tokens are published
  only as SHA-256 hashes (`sha256(slug + ":admin:" + code)`, and
  `sha256(slug + ":" + token)` cut to 24 hex characters). Keep `publish-tests.mjs` and the
  page's `checkAccess()` in step if either changes.
- Don't change a Live test's slug or delete its tasks once it has responses: results are
  tied to the slug and to task record IDs.
- Results dashboard: Test URL + `#results`, unlocked with the researcher's own Airtable
  personal access token (kept in sessionStorage only). Admin runs are left out of results.
- Sessions are posted form-encoded in `no-cors` mode because Airtable's webhook doesn't answer
  CORS preflight. Don't switch to JSON POSTs.
- Hosted per client (`hosting/`, see its README): the client Worker injects `"hosted": true`
  into `site-config`, and the page then posts sessions to its own `/api/sessions`, reaches
  Airtable through `/api/admin/airtable/*` (Cloudflare Access sign-in, no token box) and
  publishes with `/api/admin/publish`. Keep both modes working when changing the page. The
  publish checks live in `hosting/client/publish-core.mjs`, shared with
  `scripts/publish-tests.mjs`; run `cd hosting && npm test` after changing either.
  Never commit client names, base IDs or tokens: the repo is public. Merging a change to
  `index.html` or `hosting/` deploys it (workflow *Deploy hosting*); clients move onto it within
  about 5 minutes (dispatch cron, `AUTO_UPDATE_CLIENTS`). The real Cloudflare config is the repo
  secret `DISPATCH_WRANGLER_CONFIG`, never a file in the repo.
- Accessibility (WCAG 2.1 AA) was verified on the participant screens; keep focus handling,
  the `#sr-status` live region and contrast tokens intact.
- Participant questions run in order: Qualifying page, then About you page, then the tasks,
  then After the tasks page. A blank Section means Qualifying if Screen out is filled in,
  otherwise About you. Only Qualifying questions may have Screen out answers, and they can't
  be Short answer (publish refuses both).
- Anyone who picks a Screen out answer goes straight to the screen-out page (the test's
  Screen-out message, or a standard one): no more questions, no tasks. Their session is saved
  in the background (Screened out ticked, only qualifying answers), the browser is marked done,
  and they're left out of Results except the Who took part recruitment funnel.
- Every answer is saved in Screener JSON with its section and type. Results uses it for the
  Compare groups (tasks x answers) and Who took part tabs, the filter, and both CSV exports.
- Utility links (Tests › Utility links, same outline format as Tree) are the site's header
  links. Publish adds them as top-level nodes with `utility: true`. The page leaves them out of
  the main list and shows them as a smaller "Other links" group on every level; choosing one
  from inside a section resets the path to Home, logs `jump` and counts as a backtrack. Click
  paths draw them small and faded at the bottom. Footer links never go in a tree test.
- Shuffle task order (Tests checkbox, also on Setup's Tasks tab): publish adds `shuffleTasks: true`
  when there are 3+ tasks. Each participant then keeps task 1 first and gets the rest in random
  order; each answer row saves `position` (where it was shown). Results still key on task record
  IDs; the CSV exports add "Shown as task" and "Task order shown". Setup writes the field only
  when it changes, so client bases without the field still save.
