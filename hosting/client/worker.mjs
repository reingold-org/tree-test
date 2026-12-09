// Wayfinder client Worker: one copy per client, uploaded into the Workers for Platforms
// dispatch namespace by the admin page (hosting/dispatch). Every client runs this same code;
// only its bindings differ.
//
// Bindings (set at upload, never in the repo):
//   TESTS               KV namespace: published tests, their answer keys, repeat-flag keys
//   SESSIONS_QUEUE      Queue (optional): session writes, batched into Airtable by queue()
//   AIRTABLE_TOKEN      secret: token scoped to this client's base only
//   AIRTABLE_BASE_ID    this client's base
//   AIRTABLE_TABLES     optional JSON {"tests","tasks","invites","screener","sessions"}: table
//                       names or IDs, if the client's base doesn't use the standard names
//   ACCESS_TEAM_DOMAIN, ACCESS_AUD   Cloudflare Access app that guards /admin and /api/admin/*
//   DEFAULT_TEST        optional slug shown when a link has no ?test=
//
// Routes:
//   GET  /tests/<slug>.json        published test (public; no correct answers)
//   POST /api/sessions             a participant's finished session (public)
//   GET  /admin                    Access sign-in, then back to Setup or Results
//   GET  /api/admin/me             who is signed in
//   *    /api/admin/airtable/<t>   Setup and Results talk to Airtable through here
//   POST /api/admin/publish        rebuild the published tests from Airtable
//   GET  anything else             the page (index.html)

import PAGE from './index.html';
import { buildAll, problemsText } from './publish-core.mjs';
import { readSessionBody, buildSessionFields, repeatKeys, HttpError } from './sessions.mjs';
import { accessIdentity } from './access.mjs';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DEFAULT_TABLES = { tests: 'Tests', tasks: 'Tasks', invites: 'Invites', screener: 'Screener', sessions: 'Sessions' };
const AIRTABLE_BATCH = 10; // Airtable's most records per create call
const SEEN_TTL = 60 * 60 * 24 * 365; // repeat-flag keys last a year

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) return jsonResponse({ error: err.message }, err.status);
      console.error('Unhandled error', err && err.stack || err);
      return jsonResponse({ error: 'Something went wrong.' }, 500);
    }
  },

  // Writes queued sessions to Airtable, up to 10 per call. On a 429 or a server error the
  // whole batch is retried later; after the queue's max_retries it goes to the dead-letter queue.
  async queue(batch, env) {
    const msgs = batch.messages;
    for (let i = 0; i < msgs.length; i += AIRTABLE_BATCH) {
      const chunk = msgs.slice(i, i + AIRTABLE_BATCH);
      const r = await createSessions(env, chunk.map(m => m.body.fields));
      if (r.ok) chunk.forEach(m => m.ack());
      else {
        const delaySeconds = r.status === 429 ? 30 : 10;
        console.error('Airtable session write failed', r.status, (await r.text()).slice(0, 300));
        chunk.forEach(m => m.retry({ delaySeconds }));
      }
    }
  }
};

export async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path.startsWith('/tests/') && path.endsWith('.json')) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed();
    return getPublishedTest(path.slice('/tests/'.length, -'.json'.length), env);
  }
  if (path === '/api/sessions') {
    if (request.method !== 'POST') return methodNotAllowed();
    return saveSession(request, env);
  }
  if (path === '/admin' || path.startsWith('/api/admin/')) {
    const who = await accessIdentity(request, env);
    if (!who) return jsonResponse({ error: 'Sign in at /admin first.', signIn: '/admin' }, 401);
    if (path === '/admin') return Response.redirect(new URL(safeNext(url.searchParams.get('next')), url.origin).toString(), 302);
    if (path === '/api/admin/me') return jsonResponse({ email: who.email });
    if (path === '/api/admin/publish') {
      if (request.method !== 'POST') return methodNotAllowed();
      return publish(request, env);
    }
    if (path.startsWith('/api/admin/airtable/')) return airtableProxy(request, env, url);
    return jsonResponse({ error: 'Not found.' }, 404);
  }
  if (path.startsWith('/api/')) return jsonResponse({ error: 'Not found.' }, 404);
  if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed();
  return pageResponse(env);
}

/* ---------- the page ---------- */

// The page reads its settings from <script id="site-config">. Hosted, it talks only to this
// Worker: no Airtable base ID, webhook or token ever reaches the browser.
export function hostedConfig(env) {
  const t = tables(env);
  return {
    hosted: true,
    webhookUrl: '/api/sessions',
    airtableBaseId: env.AIRTABLE_BASE_ID || '', // only for the "Open in Airtable" link; useless without a sign-in
    defaultTest: env.DEFAULT_TEST || 'demo',
    testsTableId: t.tests, tasksTableId: t.tasks, invitesTableId: t.invites,
    screenerTableId: t.screener, sessionsTableId: t.sessions
  };
}

let pageCache = null;
function pageResponse(env) {
  if (!pageCache) {
    const cfg = JSON.stringify(hostedConfig(env)).replace(/</g, '\\u003c');
    const html = PAGE.replace(/(<script type="application\/json" id="site-config">)[\s\S]*?(<\/script>)/, (_, a, b) => a + cfg + b);
    if (html === PAGE) throw new Error('index.html has no site-config block to replace.');
    pageCache = html;
  }
  return new Response(pageCache, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'x-frame-options': 'SAMEORIGIN'
    }
  });
}

// Only same-site paths: "?test=x#results", "#setup", "/?test=x". Anything else goes to Setup.
export function safeNext(next) {
  const n = String(next || '');
  if (/^[?#]/.test(n)) return '/' + n;
  if (/^\/(?![/\\])/.test(n)) return n;
  return '/#setup';
}

/* ---------- published tests ---------- */

async function getPublishedTest(slug, env) {
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Not found.' }, 404);
  const body = await env.TESTS.get('test:' + slug, { cacheTtl: 60 });
  if (!body) return jsonResponse({ error: 'Not found.' }, 404);
  return new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' } });
}

/* ---------- saving sessions ---------- */

async function saveSession(request, env) {
  const b = await readSessionBody(request);
  const slug = String(b.test || '').trim().toLowerCase();
  if (!SLUG_RE.test(slug)) throw new HttpError(400, 'Unknown test.');
  if (!String(b.session_id || '').trim()) throw new HttpError(400, 'Missing session ID.');
  const secret = await env.TESTS.get('secret:' + slug, { type: 'json' });
  if (!secret) throw new HttpError(404, 'Unknown test.');

  const isAdmin = String(b.admin || '') === 'yes';
  const screenedOut = String(b.screened_out || '') === 'yes';
  const keys = repeatKeys(slug, b);
  const seen = {};
  if (!isAdmin) {
    await Promise.all(Object.entries(keys).map(async ([k, kvKey]) => { seen[k] = (await env.TESTS.get(kvKey)) || ''; }));
  }
  const fields = buildSessionFields(b, secret, seen);

  if (env.SESSIONS_QUEUE) {
    await env.SESSIONS_QUEUE.send({ fields }, { contentType: 'json' });
  } else {
    // No queue bound: write straight away, so a failure shows the participant the Retry screen.
    const r = await createSessions(env, [fields]);
    if (!r.ok) {
      console.error('Airtable session write failed', r.status, (await r.text()).slice(0, 300));
      throw new HttpError(502, 'Could not save the session. Please try again.');
    }
  }

  // Remember this session for repeat flags, like the automation does: admin runs and
  // screened-out sessions don't count. Only the first session per key is kept.
  if (!isAdmin && !screenedOut) {
    const sid = String(b.session_id).slice(0, 64);
    await Promise.all(Object.entries(keys).filter(([k]) => !seen[k]).map(([, kvKey]) => env.TESTS.put(kvKey, sid, { expirationTtl: SEEN_TTL })));
  }
  return jsonResponse({ ok: true });
}

function createSessions(env, fieldsList) {
  return airtable(env, 'POST', tables(env).sessions, '', { records: fieldsList.map(fields => ({ fields })), typecast: true });
}

/* ---------- Setup and Results: Airtable proxy ---------- */

async function airtableProxy(request, env, url) {
  const table = decodeURIComponent(url.pathname.slice('/api/admin/airtable/'.length));
  const allowed = Object.values(tables(env));
  if (!allowed.includes(table)) return jsonResponse({ error: { type: 'TABLE_NOT_ALLOWED', message: 'That table is not available here.' } }, 404);
  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(request.method)) return methodNotAllowed();
  const body = ['POST', 'PATCH'].includes(request.method) ? await request.text() : undefined;
  const r = await fetch(airtableUrl(env, table, url.search.slice(1)), {
    method: request.method,
    headers: { Authorization: 'Bearer ' + env.AIRTABLE_TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body
  });
  return new Response(r.body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' } });
}

/* ---------- publishing ---------- */

// Replaces scripts/publish-tests.mjs + the GitHub Action for hosted clients: reads every
// Test, Task, Invite and Screener record, runs the same checks, and stores the result in KV.
async function publish(request, env) {
  let recordId = '';
  try { recordId = String(((await request.json()) || {}).recordId || ''); } catch { /* no body */ }
  if (recordId && !/^rec[A-Za-z0-9]{14}$/.test(recordId)) throw new HttpError(400, 'Bad record ID.');

  const t = tables(env);
  const [tests, tasks, invites, screener] = await Promise.all([t.tests, t.tasks, t.invites, t.screener].map(name => fetchAllRecords(env, name)));
  const { built, bad } = await buildAll({ tests, tasks, invites, screener }, sha256Hex);

  if (bad.length) {
    const problems = problemsText(bad);
    if (recordId) await markPublish(env, recordId, 'Failed: ' + bad.flatMap(b => b.problems).join(' ').slice(0, 300));
    return jsonResponse({ ok: false, problems }, 422);
  }

  const keep = new Set(built.map(b => b.slug));
  await Promise.all(built.flatMap(b => [
    env.TESTS.put('test:' + b.slug, JSON.stringify(b.out)),
    env.TESTS.put('secret:' + b.slug, JSON.stringify(b.secret))
  ]));
  const removed = [];
  for (const prefix of ['test:', 'secret:']) {
    let cursor;
    do {
      const page = await env.TESTS.list({ prefix, cursor });
      for (const k of page.keys) {
        const slug = k.name.slice(prefix.length);
        if (!keep.has(slug)) { await env.TESTS.delete(k.name); if (prefix === 'test:') removed.push(slug); }
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
  if (recordId) await markPublish(env, recordId, 'Published', new Date().toISOString());
  return jsonResponse({
    ok: true,
    published: built.map(b => ({ slug: b.slug, closed: b.out.closed, tasks: b.out.tasks.length })),
    removed
  });
}

async function markPublish(env, recordId, status, when) {
  const fields = { 'Publish status': status };
  if (when) fields['Last published'] = when;
  const r = await airtable(env, 'PATCH', tables(env).tests, '', { records: [{ id: recordId, fields }] });
  if (!r.ok) console.error('Could not update Publish status', r.status, (await r.text()).slice(0, 300));
}

/* ---------- Airtable helpers ---------- */

function tables(env) {
  let custom = {};
  if (env.AIRTABLE_TABLES) { try { custom = JSON.parse(env.AIRTABLE_TABLES); } catch { /* use defaults */ } }
  return { ...DEFAULT_TABLES, ...custom };
}

function airtableUrl(env, table, query) {
  return `https://api.airtable.com/v0/${encodeURIComponent(env.AIRTABLE_BASE_ID)}/${encodeURIComponent(table)}${query ? '?' + query : ''}`;
}

function airtable(env, method, table, query, body) {
  return fetch(airtableUrl(env, table, query), {
    method,
    headers: { Authorization: 'Bearer ' + env.AIRTABLE_TOKEN, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
}

async function fetchAllRecords(env, table) {
  const out = [];
  let offset = '';
  do {
    const r = await airtable(env, 'GET', table, 'pageSize=100' + (offset ? '&offset=' + encodeURIComponent(offset) : ''));
    if (!r.ok) throw new HttpError(502, `Airtable ${table}: HTTP ${r.status}`);
    const d = await r.json();
    out.push(...(d.records || []));
    offset = d.offset || '';
  } while (offset);
  return out;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
}

/* ---------- responses ---------- */

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}
function methodNotAllowed() { return jsonResponse({ error: 'Method not allowed.' }, 405); }
