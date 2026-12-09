import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { handle, safeNext } from '../client/worker.mjs';
import { buildSessionFields, normPath } from '../client/sessions.mjs';
import { MemoryKV, MemoryQueue, mockFetch, sampleDump } from './helpers.mjs';

const BASE = 'appCLIENT00000001';
function env(extra = {}) {
  return { TESTS: new MemoryKV(), SESSIONS_QUEUE: new MemoryQueue(), AIRTABLE_TOKEN: 'patSECRET', AIRTABLE_BASE_ID: BASE, ALLOW_NO_ACCESS: 'true', ...extra };
}
function withFetch(mock, fn) {
  const real = globalThis.fetch; globalThis.fetch = mock;
  return Promise.resolve(fn()).finally(() => { globalThis.fetch = real; });
}
const req = (path, init) => new Request('https://acme.tree-test.example' + path, init);
// An Airtable that serves the sample dump and records writes.
function airtableMock(dump = sampleDump()) {
  const byTable = { Tests: dump.tests, Tasks: dump.tasks, Invites: dump.invites, Screener: dump.screener };
  return mockFetch([
    ['GET', /api\.airtable\.com\/v0\/appCLIENT00000001\/(\w+)\?pageSize=100/, (r, m) => ({ records: byTable[m[1]] })],
    ['GET', /api\.airtable\.com\/v0\/appCLIENT00000001\/Sessions\?/, () => ({ records: [] })],
    ['PATCH', /api\.airtable\.com\/v0\/appCLIENT00000001\/Tests$/, () => ({ records: [] })],
    ['POST', /api\.airtable\.com\/v0\/appCLIENT00000001\/Sessions$/, () => ({ records: [{ id: 'recNEW' }] })]
  ]);
}
const form = o => new URLSearchParams(o).toString();
const session = extra => form({
  session_id: 's_1', submitted_at: '2026-12-09T00:00:00Z', test: 'library', study: 'Library website', respondent: '',
  browser_id: 'b_1', invite_token: 'INVT0000000001', panel_id: '', admin: 'no', tasks: '2', direct: '1', total_time_s: '12.5',
  answers_json: JSON.stringify([
    { task_id: 'recTASK0000000001', landed_path: 'Home > About > Hours', skipped: 'no' },
    { task_id: 'recTASK0000000002', landed_path: 'Borrow > Catalog', skipped: 'no' }
  ]),
  screener_json: '[]', screened_out: 'no', ...extra
});
const post = body => req('/api/sessions', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });

test('the page is served with hosted settings and no Airtable secrets', async () => {
  const r = await handle(req('/?test=library'), env());
  assert.equal(r.status, 200);
  const html = await r.text();
  const cfg = JSON.parse(html.match(/<script type="application\/json" id="site-config">([\s\S]*?)<\/script>/)[1]);
  assert.equal(cfg.hosted, true);
  assert.equal(cfg.webhookUrl, '/api/sessions');
  assert.equal(cfg.sessionsTableId, 'Sessions');
  assert.ok(!html.includes('hooks.airtable.com'));
  assert.ok(!html.includes('patSECRET'));
});

test('publish stores public tests and private answer keys, and updates Airtable', async () => {
  const e = env(); const mock = airtableMock();
  const r = await withFetch(mock, () => handle(req('/api/admin/publish', { method: 'POST', body: JSON.stringify({ recordId: 'recTEST0000000001' }) }), e));
  assert.equal(r.status, 200, await r.clone().text());
  assert.deepEqual((await r.json()).published.map(p => p.slug), ['library']);
  assert.ok(e.TESTS.map.has('test:library') && e.TESTS.map.has('secret:library'));
  assert.ok(!e.TESTS.map.get('test:library').includes('About > Hours'));
  const patch = mock.calls.find(c => c.method === 'PATCH');
  assert.equal(patch.body.records[0].fields['Publish status'], 'Published');
  assert.equal(patch.headers.get('authorization'), 'Bearer patSECRET');

  const t = await handle(req('/tests/library.json'), e);
  assert.equal(t.status, 200);
  assert.equal((await t.json()).slug, 'library');
  assert.equal((await handle(req('/tests/secret:library.json'), e)).status, 404);
  assert.equal((await handle(req('/tests/draft.json'), e)).status, 404);
});

test('publish refuses a broken test and says why', async () => {
  const dump = sampleDump(); dump.tasks[0].fields['Correct answers'] = 'Nowhere > Page';
  const e = env(); const mock = airtableMock(dump);
  const r = await withFetch(mock, () => handle(req('/api/admin/publish', { method: 'POST', body: '{"recordId":"recTEST0000000001"}' }), e));
  assert.equal(r.status, 422);
  assert.match((await r.json()).problems, /isn't a page in the Tree/);
  assert.equal(e.TESTS.map.size, 0);
  assert.match(mock.calls.find(c => c.method === 'PATCH').body.records[0].fields['Publish status'], /^Failed: /);
});

test('publish removes tests that are no longer Live or Closed', async () => {
  const e = env();
  await e.TESTS.put('test:old', '{}'); await e.TESTS.put('secret:old', '{}');
  const r = await withFetch(airtableMock(), () => handle(req('/api/admin/publish', { method: 'POST' }), e));
  assert.deepEqual((await r.json()).removed, ['old']);
  assert.ok(!e.TESTS.map.has('test:old') && !e.TESTS.map.has('secret:old'));
});

async function published() {
  const e = env();
  await withFetch(airtableMock(), () => handle(req('/api/admin/publish', { method: 'POST' }), e));
  return e;
}

test('a session is scored, linked and queued; a second from the same browser is flagged', async () => {
  const e = await published();
  const r = await handle(post(session()), e);
  assert.equal(r.status, 200);
  const f = e.SESSIONS_QUEUE.sent[0].fields;
  assert.equal(f['Correct'], 2);
  assert.deepEqual(JSON.parse(f['Answers JSON']).map(a => a.correct), ['yes', 'yes']);
  assert.deepEqual(f['Test'], ['recTEST0000000001']);
  assert.deepEqual(f['Invite'], ['recINVT0000000001']);
  assert.equal(f['Possible duplicate'], false);

  await handle(post(session({ session_id: 's_2', invite_token: '' })), e);
  const f2 = e.SESSIONS_QUEUE.sent[1].fields;
  assert.equal(f2['Possible duplicate'], true);
  assert.equal(f2['Duplicate reason'], 'same browser as s_1');
});

test('admin runs and screened-out sessions never count as earlier sessions', async () => {
  const e = await published();
  await handle(post(session({ session_id: 's_admin', admin: 'yes' })), e);
  await handle(post(session({ session_id: 's_out', screened_out: 'yes' })), e);
  await handle(post(session({ session_id: 's_real' })), e);
  assert.equal(e.SESSIONS_QUEUE.sent[0].fields['Possible duplicate'], false);
  assert.equal(e.SESSIONS_QUEUE.sent[2].fields['Possible duplicate'], false);
});

test('without a queue, sessions go straight to Airtable and a failure asks the page to retry', async () => {
  const e = await published(); delete e.SESSIONS_QUEUE;
  const ok = airtableMock();
  assert.equal((await withFetch(ok, () => handle(post(session()), e))).status, 200);
  const write = ok.calls.find(c => c.method === 'POST');
  assert.equal(write.body.records[0].fields['Session ID'], 's_1');
  const down = mockFetch([['POST', /Sessions$/, () => new Response('busy', { status: 429 })]]);
  assert.equal((await withFetch(down, () => worker.fetch(post(session({ session_id: 's_9', browser_id: 'b_9' })), e))).status, 502);
});

test('sessions for unknown tests or with bad bodies are refused', async () => {
  const e = await published();
  assert.equal((await worker.fetch(post(session({ test: 'nope' })), e)).status, 404);
  assert.equal((await worker.fetch(post(session({ test: '../x' })), e)).status, 400);
  assert.equal((await worker.fetch(post('x'.repeat(100_001)), e)).status, 413);
  assert.equal((await worker.fetch(req('/api/sessions'), e)).status, 405);
});

test('the queue consumer writes batches of 10 and retries on rate limits', async () => {
  const msgs = Array.from({ length: 23 }, (_, i) => ({ body: { fields: { 'Session ID': 's' + i } }, acked: false, retried: null, ack() { this.acked = true; }, retry(o) { this.retried = o; } }));
  let n = 0;
  const mock = mockFetch([['POST', /Sessions$/, () => (++n === 2 ? new Response('slow down', { status: 429 }) : { records: [] })]]);
  await withFetch(mock, () => worker.queue({ messages: msgs }, env()));
  assert.deepEqual(mock.calls.map(c => c.body.records.length), [10, 10, 3]);
  assert.equal(msgs.filter(m => m.acked).length, 13);
  assert.deepEqual(msgs[10].retried, { delaySeconds: 30 });
});

test('the Airtable proxy needs a sign-in and only reaches this client\'s tables', async () => {
  const signedOut = env({ ALLOW_NO_ACCESS: undefined, ACCESS_TEAM_DOMAIN: 'x.cloudflareaccess.com', ACCESS_AUD: 'aud' });
  assert.equal((await handle(req('/api/admin/airtable/Tests'), signedOut)).status, 401);
  assert.equal((await handle(req('/admin'), signedOut)).status, 401);

  const e = env(); const mock = airtableMock();
  const r = await withFetch(mock, () => handle(req('/api/admin/airtable/Sessions?pageSize=100&filterByFormula=x'), e));
  assert.equal(r.status, 200);
  assert.equal(mock.calls[0].url, `https://api.airtable.com/v0/${BASE}/Sessions?pageSize=100&filterByFormula=x`);
  assert.equal((await handle(req('/api/admin/airtable/Secrets'), e)).status, 404);
  assert.equal((await handle(req('/api/admin/airtable/..%2F..%2Fmeta'), e)).status, 404);
});

test('/admin sends people back only to this site', async () => {
  const r = await handle(req('/admin?next=' + encodeURIComponent('?test=library#results')), env());
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), 'https://acme.tree-test.example/?test=library#results');
  assert.equal(safeNext('//evil.example'), '/#setup');
  assert.equal(safeNext('https://evil.example'), '/#setup');
  assert.equal(safeNext('/\\evil'), '/#setup');
});

test('scoring matches the Airtable automation\'s rules', () => {
  assert.equal(normPath('Home > Members > What Tier Am I?'), 'members > what tier am i?');
  assert.equal(normPath('members  ›  what tier am i?'), 'members > what tier am i?');
  const secret = { testRecordId: 'recT', rootLabel: 'Home', answerKey: { t1: ['a > b'] }, inviteRecords: {} };
  const f = buildSessionFields({ test: 'x', answers_json: JSON.stringify([{ task_id: 't1', landed_path: 'A > B', skipped: 'yes' }]) }, secret);
  assert.equal(f['Correct'], 0); // skipped never counts
});
