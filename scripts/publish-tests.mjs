#!/usr/bin/env node
// Publish tree tests from Airtable as public files: tests/<slug>.json
//
// Every test whose Status is Live or Closed is written out; Draft tests and tests
// that were deleted have their file removed. The public file holds what a
// participant sees (tree, task wording, copy) plus scrambled (SHA-256) copies of
// the admin code and invite tokens. Correct answers are checked here but never
// written out: they stay in Airtable.
//
// Two ways to run it:
//   AIRTABLE_TOKEN=pat... node scripts/publish-tests.mjs        (reads Airtable directly)
//   node scripts/publish-tests.mjs --from records.json           (reads a saved dump)
// A dump is {"tests":[...], "tasks":[...], "invites":[...], "screener":[...]}, each an array of
// Airtable records ({id, fields}) using field names. Claude uses this route.
//
// Exits non-zero, writing nothing, if any Live/Closed test has a problem.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, unlinkSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { buildAll } from '../hosting/client/publish-core.mjs';
import { fileURLToPath } from 'node:url';

const BASE_ID = 'appIT5nBvbDXS8Qzj';
const TABLES = { tests: 'Tests', tasks: 'Tasks', invites: 'Invites', screener: 'Screener' };
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'tests');

const sha256 = async s => createHash('sha256').update(s, 'utf8').digest('hex');

async function fetchTable(table, token) {
  const out = [];
  let offset = '';
  do {
    const url = `https://api.airtable.com/v0/${BASE_ID}/${encodeURIComponent(table)}?pageSize=100${offset ? '&offset=' + offset : ''}`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`Airtable ${table}: HTTP ${r.status} ${await r.text()}`);
    const d = await r.json();
    out.push(...d.records);
    offset = d.offset || '';
  } while (offset);
  return out;
}

async function loadRecords() {
  const i = process.argv.indexOf('--from');
  if (i !== -1) return JSON.parse(readFileSync(process.argv[i + 1], 'utf8'));
  const token = process.env.AIRTABLE_TOKEN;
  if (!token) throw new Error('Set AIRTABLE_TOKEN or pass --from <dump.json>.');
  const [tests, tasks, invites, screener] = await Promise.all(Object.values(TABLES).map(t => fetchTable(t, token)));
  return { tests, tasks, invites, screener };
}

const records = await loadRecords();
const { built, bad } = await buildAll(records, sha256);

if (bad.length) {
  console.error('Nothing was published. Fix these in Airtable first:\n');
  bad.forEach(b => { console.error(`${b.name || '(unnamed test)'} [${b.slug}]`); b.problems.forEach(p => console.error('  - ' + p)); });
  process.exit(1);
}

if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR);
const keep = new Set(built.map(b => b.slug + '.json'));
for (const file of readdirSync(OUT_DIR)) {
  if (file.endsWith('.json') && !keep.has(file)) { unlinkSync(join(OUT_DIR, file)); console.log(`removed  tests/${file} (not Live or Closed any more)`); }
}
for (const b of built) {
  writeFileSync(join(OUT_DIR, b.slug + '.json'), JSON.stringify(b.out, null, 2) + '\n');
  console.log(`${b.out.closed ? 'closed ' : 'live   '}  tests/${b.slug}.json  (${b.out.tasks.length} tasks, ${b.out.screener.length} screener questions, ${b.out.repeatProtection.mode})`);
}
