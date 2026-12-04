# Wayfinder tree test

A free, self-hosted tree-testing tool. One page runs every test:

    https://reingold-research.github.io/tree-test/?test=<slug>

- **Set up a test in Airtable** (base *Wayfinder Tree Test Results*): a record in **Tests**
  with the menu tree, optional utility (header) links and participant copy, a record per task in **Tasks** with its correct
  answers, optional **Screener** questions asked before the tasks, and (optionally) one
  **Invites** record per participant. Step-by-step directions
  are in the base's **How to** table.
- **Publish** with the *Publish tests from Airtable* GitHub Action (Actions tab → Run
  workflow) or by asking Claude. Either builds `tests/<slug>.json` and opens a pull request;
  merging it puts the test live.
- **Results** save to Airtable's **Sessions** table through the *Save tree test session
  (multi-test)* automation. Charts and click paths: the test's URL with `#results` on the
  end, unlocked with your own Airtable personal access token.

Correct answers never leave Airtable. The admin code and invite tokens are published only as
hashes.

Repeat protection: a browser that finished a test can't retake it; every session carries an
anonymous browser ID, and the save automation flags (never rejects) sessions that repeat a
browser, invite token or panel ID on the same test. Per test you can also require personal
invite links or a panel participant ID. The test's Admin URL skips all of this for the team
and keeps those runs out of results.

| File | Purpose |
| --- | --- |
| `index.html` | The page: participant flow and Results dashboard |
| `tests/*.json` | Generated, one per Live/Closed test. Don't edit by hand |
| `scripts/publish-tests.mjs` | Builds `tests/*.json` from Airtable, with checks |
| `.github/workflows/publish-tests.yml` | Runs the script and opens a pull request |
| `airtable/save-session.js` | Reference copy of the Airtable automation's script |
| `CLAUDE.md` | How Claude publishes tests |
