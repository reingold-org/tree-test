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
import { fileURLToPath } from 'node:url';

const BASE_ID = 'appIT5nBvbDXS8Qzj';
const TABLES = { tests: 'Tests', tasks: 'Tasks', invites: 'Invites', screener: 'Screener' };
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'tests');

const sha256 = s => createHash('sha256').update(s, 'utf8').digest('hex');
const fnv = s => { let h = 0x811c9dc5; for (const c of s) { h ^= c.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(36); };
const norm = p => String(p || '').split(/\s*[>›]\s*/).map(x => x.trim().replace(/\s+/g, ' ').toLowerCase()).filter(Boolean);
const str = v => Array.isArray(v) ? v.join(', ') : (v == null ? '' : String(v));
const links = v => (Array.isArray(v) ? v : []).map(x => typeof x === 'string' ? x : x && x.id).filter(Boolean);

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

// "Members\n  My Benefits\n    What Tier Am I?" -> nested tree under Home.
// fieldName labels problems ("Tree" or "Utility links"); pass an existing root to add to it.
function parseTree(text, problems, fieldName = 'Tree', root = { id: 'root', label: 'Home', children: [] }) {
  const stack = [{ node: root, depth: -1 }];
  const added = [];
  String(text || '').split(/\r?\n/).forEach((raw, n) => {
    if (!raw.trim()) return;
    const indent = raw.replace(/\t/g, '  ').match(/^ */)[0].length;
    const depth = Math.floor(indent / 2);
    const label = raw.trim().replace(/^[-*•]\s+/, '');
    while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
    const parent = stack[stack.length - 1];
    if (depth > parent.depth + 1) problems.push(`${fieldName} line ${n + 1} ("${label}") is indented more than one level past the line above it.`);
    const path = [...stack.slice(1).map(s => s.node.label), label].join(' > ');
    const node = { id: 'n_' + fnv(path.toLowerCase()), label, children: [] };
    if (parent.node.children.some(c => c.label.toLowerCase() === label.toLowerCase())) problems.push(`"${path}" appears twice${fieldName === 'Tree' ? ' in the tree' : ' (in Tree and Utility links, or twice in Utility links)'}.`);
    parent.node.children.push(node);
    if (parent.node === root) added.push(node);
    stack.push({ node, depth });
  });
  if (fieldName === 'Tree' && !root.children.length) problems.push('The Tree field is empty.');
  return { root, added };
}

function findByPath(tree, parts) {
  let node = tree;
  if (parts[0] === tree.label.toLowerCase()) parts = parts.slice(1);
  for (const p of parts) {
    node = (node.children || []).find(c => c.label.toLowerCase() === p);
    if (!node) return null;
  }
  return node === tree ? null : node;
}

function buildTest(test, allTasks, allInvites, allScreener) {
  const f = test.fields;
  const problems = [];
  const slug = str(f['Slug']).trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) problems.push(`Slug "${slug}" must be lowercase letters, numbers and dashes.`);
  const tree = parseTree(f['Tree'], problems).root;
  // Utility links (header links like Careers or Sign in): top-level items marked utility, which the
  // page shows smaller, apart from the main menu, on every level. Same outline format as Tree.
  parseTree(f['Utility links'], problems, 'Utility links', tree).added.forEach(n => { n.utility = true; });

  const tasks = allTasks
    .filter(t => links(t.fields['Test']).includes(test.id))
    .sort((a, b) => (a.fields['Order'] ?? 1e9) - (b.fields['Order'] ?? 1e9));
  if (!tasks.length) problems.push('No tasks are linked to this test.');
  tasks.forEach((t, i) => {
    const label = `Task ${t.fields['Order'] ?? i + 1}`;
    if (!str(t.fields['Task']).trim()) problems.push(`${label} has no wording.`);
    const lines = str(t.fields['Correct answers']).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) problems.push(`${label} has no correct answer.`);
    lines.forEach(l => {
      const node = findByPath(tree, norm(l));
      if (!node) problems.push(`${label}: correct answer "${l}" isn't a page in the Tree (check spelling and the " > " between levels).`);
      else if (node.children.length) problems.push(`${label}: correct answer "${l}" is a section, not a page participants can pick. Use one of the pages under it.`);
    });
  });

  const modeName = str(f['Repeat protection']) || 'Open link';
  const mode = { 'Open link': 'open', 'Invite tokens': 'tokens', 'Panel ID': 'panel' }[modeName] || 'open';
  const repeatProtection = { mode };
  if (mode === 'panel') {
    repeatProtection.panelParam = str(f['Panel ID parameter']).trim();
    if (!repeatProtection.panelParam) problems.push('Repeat protection is Panel ID but "Panel ID parameter" is empty.');
  }
  if (mode === 'tokens') {
    const tokens = allInvites
      .filter(inv => links(inv.fields['Test']).includes(test.id))
      .map(inv => inv.id.replace(/^rec/, ''));
    if (!tokens.length) problems.push('Repeat protection is Invite tokens but no Invites are linked to this test.');
    repeatProtection.tokenHashes = tokens.map(t => sha256(`${slug}:${t}`).slice(0, 24)).sort();
  }

  // Participant questions (the Screener table), in three sections:
  //   qualify: first page; a Screen out answer ends the study on the screen-out page
  //   about:   after qualifying, info only
  //   after:   follow-up questions once the tasks are done
  // A blank Section means qualify when Screen out is filled in, otherwise about.
  const SECTIONS = { 'Qualifying': 'qualify', 'About you': 'about', 'After the tasks': 'after' };
  const TYPES = { 'Pick one': 'one', 'Pick any': 'any', 'Short answer': 'text' };
  const screener = allScreener
    .filter(q => links(q.fields['Test']).includes(test.id))
    .sort((a, b) => (a.fields['Order'] ?? 1e9) - (b.fields['Order'] ?? 1e9))
    .map((q, i) => {
      const label = `Screener question ${q.fields['Order'] ?? i + 1}`;
      const text = str(q.fields['Question']).trim();
      const type = TYPES[str(q.fields['Answer type'])] || 'one';
      const options = type === 'text' ? [] : str(q.fields['Options']).split(/\r?\n/).map(o => o.trim()).filter(Boolean);
      const screenOut = str(q.fields['Screen out']).split(/\r?\n/).map(o => o.trim()).filter(Boolean);
      const sectionName = str(q.fields['Section']);
      if (sectionName && !SECTIONS[sectionName]) problems.push(`${label}: Section "${sectionName}" isn't one of Qualifying, About you, After the tasks.`);
      const section = SECTIONS[sectionName] || (screenOut.length ? 'qualify' : 'about');
      if (!text) problems.push(`${label} has no wording.`);
      if (type !== 'text' && options.length < 2) problems.push(`${label} needs at least two options (one per line).`);
      if (type === 'text' && section === 'qualify') problems.push(`${label} is a Short answer, which can't qualify anyone. Make it Pick one or Pick any, or move it to About you or After the tasks.`);
      if (screenOut.length && section !== 'qualify') problems.push(`${label} has Screen out answers but its Section is "${sectionName}". Only Qualifying questions can screen people out.`);
      screenOut.forEach(o => { if (!options.includes(o)) problems.push(`${label}: screen-out answer "${o}" doesn't match any option exactly.`); });
      if (screenOut.length && screenOut.length === options.length) problems.push(`${label} screens out every answer.`);
      return { id: q.id, text, type, section, options, screenOut };
    });
  const sectionOrder = { qualify: 0, about: 1, after: 2 };
  screener.sort((a, b) => sectionOrder[a.section] - sectionOrder[b.section]); // stable: keeps Order within a section

  const adminCode = test.id.replace(/^rec/, '');
  const out = {
    slug,
    title: str(f['Participant title']).trim() || str(f['Name']).trim(),
    intro: str(f['Intro']).trim(),
    thankYou: str(f['Thank-you message']).trim(),
    screenOutMessage: str(f['Screen-out message']).trim(),
    closed: str(f['Status']) === 'Closed',
    tree,
    screener,
    tasks: tasks.map(t => ({ id: t.id, text: str(t.fields['Task']).trim() })),
    repeatProtection,
    adminHash: sha256(`${slug}:admin:${adminCode}`)
  };
  const legacy = str(f['Earlier study title']).trim();
  if (legacy) out.legacyStudyTitle = legacy;
  return { slug, name: str(f['Name']), out, problems };
}

const { tests = [], tasks = [], invites = [], screener = [] } = await loadRecords();
const publish = tests.filter(t => ['Live', 'Closed'].includes(str(t.fields['Status'])));
const built = publish.map(t => buildTest(t, tasks, invites, screener));

const slugs = built.map(b => b.slug);
slugs.filter((s, i) => slugs.indexOf(s) !== i).forEach(s => {
  built.filter(b => b.slug === s).forEach(b => b.problems.push(`Another Live/Closed test also uses the slug "${s}".`));
});

const bad = built.filter(b => b.problems.length);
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
