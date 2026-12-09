import test from 'node:test';
import assert from 'node:assert/strict';
import dispatchWorker from '../dispatch/worker.mjs';
import { clientFromHost, provisionClient, deleteClient, setPaused, updateClient, redeployClient, InputError } from '../dispatch/clients.mjs';
import { accessAppBody, CLIENT_VERSION } from '../dispatch/cloudflare.mjs';
import { verifyAccessJwt } from '../client/access.mjs';
import { MemoryKV, mockFetch } from './helpers.mjs';

const PATTERN = '{client}.tree-test.example.dev';
function env(extra = {}) {
  return {
    CLIENTS: new MemoryKV(), HOST_PATTERN: PATTERN, ADMIN_HOST: 'admin.tree-test.example.dev',
    CF_ACCOUNT_ID: 'acct', CF_API_TOKEN: 'cf-token', DISPATCH_NAMESPACE: 'tree-test',
    ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com', ALLOW_NO_ACCESS: 'true', ...extra
  };
}
const input = extra => ({ name: 'Acme Health', slug: 'acme', airtableBaseId: 'appACME0000000001', airtableToken: 'patABCDEFGHIJKLMNOPQRSTUVWXYZ.123', emails: 'aj@example.com', domains: '', ...extra });

// A fake Cloudflare + Airtable API.
function cfMock({ consumerFails = false, failStep = null } = {}) {
  let n = 0;
  const ok = result => ({ success: true, errors: [], result });
  const fail = msg => Response.json({ success: false, errors: [{ code: 10000, message: msg }] }, { status: 400 });
  return mockFetch([
    ['GET', /api\.airtable\.com\/v0\/appACME0000000001\/Tests/, () => ({ records: [] })],
    ['GET', /api\.airtable\.com/, () => new Response('{}', { status: 404 })],
    ['POST', /\/storage\/kv\/namespaces$/, () => failStep === 'kv' ? fail('kv down') : ok({ id: 'kv1' })],
    ['DELETE', /\/storage\/kv\/namespaces\//, () => ok(null)],
    ['POST', /\/queues$/, (r, m, b) => ok({ queue_id: 'q' + (++n), queue_name: b.queue_name })],
    ['DELETE', /\/queues\/[^/]+$/, () => ok(null)],
    ['POST', /\/queues\/[^/]+\/consumers$/, () => consumerFails ? fail('not supported for dispatch namespace scripts') : ok({})],
    ['POST', /\/access\/apps$/, () => failStep === 'access' ? fail('access down') : ok({ id: 'app1', aud: 'aud-acme' })],
    ['PUT', /\/access\/apps\/app1$/, () => ok({ id: 'app1', aud: 'aud-acme' })],
    ['DELETE', /\/access\/apps\//, () => ok(null)],
    ['PUT', /\/workers\/dispatch\/namespaces\/tree-test\/scripts\/client-acme\/secrets$/, () => ok({})],
    ['PUT', /\/workers\/dispatch\/namespaces\/tree-test\/scripts\/client-acme$/, () => ok({ id: 'client-acme' })],
    ['DELETE', /\/workers\/dispatch\/namespaces\/tree-test\/scripts\/client-acme/, () => ok(null)]
  ]);
}
async function uploadMetadata(call) { return JSON.parse(await call.body.get('metadata').text()); }

test('hostnames map to clients by the configured pattern', () => {
  assert.equal(clientFromHost('acme.tree-test.example.dev', PATTERN), 'acme');
  assert.equal(clientFromHost('ACME.tree-test.example.dev:443', PATTERN), 'acme');
  assert.equal(clientFromHost('admin.tree-test.example.dev', PATTERN), null);
  assert.equal(clientFromHost('a.b.tree-test.example.dev', PATTERN), null);
  assert.equal(clientFromHost('acme.other.dev', PATTERN), null);
  assert.equal(clientFromHost('acme-treetest.example.dev', '{client}-treetest.example.dev'), 'acme');
});

test('spinning up creates KV, queues, Access and the Worker, and records each step', async () => {
  const e = env(); const mock = cfMock();
  const c = await provisionClient(e, input(), 'eric@example.com', { fetcher: mock });
  assert.equal(c.status, 'active');
  assert.equal(c.queueMode, 'queue');
  assert.equal(c.hostname, 'acme.tree-test.example.dev');
  assert.equal(c.version, CLIENT_VERSION);
  assert.equal(JSON.stringify(c).includes('patABC'), false, 'token never stored in the registry');

  const uploads = mock.calls.filter(x => x.method === 'PUT' && x.url.endsWith('/scripts/client-acme'));
  assert.equal(uploads.length, 2);
  const first = await uploadMetadata(uploads[0]), second = await uploadMetadata(uploads[1]);
  assert.equal(first.main_module, 'worker.mjs');
  assert.ok(first.bindings.some(b => b.type === 'secret_text' && b.name === 'AIRTABLE_TOKEN'));
  assert.ok(!first.bindings.some(b => b.type === 'queue'));
  assert.ok(second.bindings.some(b => b.type === 'queue' && b.queue_name === 'tree-test-acme-sessions'));
  assert.ok(!second.bindings.some(b => b.type === 'secret_text'));
  assert.deepEqual(second.keep_bindings, ['secret_text']);
  assert.ok(second.bindings.some(b => b.name === 'ACCESS_AUD' && b.text === 'aud-acme'));
  assert.ok(uploads[0].body.get('index.html'), 'page uploaded as a module');

  const consumer = mock.calls.find(x => x.url.endsWith('/consumers'));
  assert.equal(consumer.body.script_name, 'client-acme');
  assert.equal(consumer.body.settings.max_concurrency, 1);
  assert.equal(consumer.headers.get('authorization'), 'Bearer cf-token');
});

test('if the queue can\'t be connected, the client writes straight to Airtable and says so', async () => {
  const e = env();
  const c = await provisionClient(e, input(), 'x', { fetcher: cfMock({ consumerFails: true }) });
  assert.equal(c.status, 'active');
  assert.equal(c.queueMode, 'direct');
  assert.match(c.warning, /straight to Airtable/);
});

test('bad input and bad Airtable tokens stop before anything is created', async () => {
  const mock = cfMock();
  await assert.rejects(provisionClient(env(), input({ slug: 'admin' }), 'x', { fetcher: mock }), InputError);
  await assert.rejects(provisionClient(env(), input({ slug: 'A b' }), 'x', { fetcher: mock }), InputError);
  await assert.rejects(provisionClient(env(), input({ emails: '', domains: '' }), 'x', { fetcher: mock }), InputError);
  await assert.rejects(provisionClient(env(), input({ airtableBaseId: 'appWRONG000000001' }), 'x', { fetcher: mock }), /can't read/);
  assert.ok(!mock.calls.some(c => c.url.includes('api.cloudflare.com')));
});

test('a failed spin-up is marked failed and can be deleted cleanly', async () => {
  const e = env(); const mock = cfMock({ failStep: 'access' });
  await assert.rejects(provisionClient(e, input(), 'x', { fetcher: mock }), /Create Access app/);
  const rec = JSON.parse(e.CLIENTS.map.get('client:acme'));
  assert.equal(rec.status, 'failed');
  assert.equal(rec.kvId, 'kv1');
  await deleteClient(e, 'acme', 'acme', { fetcher: mock });
  assert.equal(e.CLIENTS.map.size, 0);
  assert.ok(mock.calls.some(c => c.method === 'DELETE' && c.url.includes('/storage/kv/namespaces/kv1')));
});

test('pause, resume, edit and delete', async () => {
  const e = env(); const mock = cfMock();
  await provisionClient(e, input(), 'x', { fetcher: mock });
  assert.equal((await setPaused(e, 'acme', true)).status, 'paused');
  assert.equal((await setPaused(e, 'acme', false)).status, 'active');

  const u = await updateClient(e, 'acme', { emails: 'aj@example.com, eric@example.com', airtableToken: 'patNEWNEWNEWNEWNEWNEWNEWNEW.9' }, { fetcher: mock });
  assert.deepEqual(u.emails, ['aj@example.com', 'eric@example.com']);
  const accessPut = mock.calls.find(c => c.method === 'PUT' && c.url.endsWith('/access/apps/app1'));
  assert.equal(accessPut.body.policies[0].include.length, 2);
  assert.equal(mock.calls.find(c => c.url.endsWith('/secrets')).body.text, 'patNEWNEWNEWNEWNEWNEWNEWNEW.9');

  await assert.rejects(deleteClient(e, 'acme', 'wrong', { fetcher: mock }), /Type "acme"/);
  await deleteClient(e, 'acme', 'acme', { fetcher: mock });
  assert.equal(e.CLIENTS.map.size, 0);
  for (const re of [/scripts\/client-acme\?force=true/, /\/queues\/q1$/, /\/queues\/q2$/, /\/access\/apps\/app1$/, /namespaces\/kv1$/]) {
    assert.ok(mock.calls.some(c => c.method === 'DELETE' && re.test(c.url)), 'deleted ' + re);
  }
});

test('the Access app guards only the researcher paths', () => {
  const b = accessAppBody({ name: 'x', hostname: 'acme.t.dev', emails: ['a@b.co'], domains: ['b.co'] });
  assert.deepEqual(b.destinations.map(d => d.uri), ['acme.t.dev/admin', 'acme.t.dev/api/admin']);
  assert.deepEqual(b.policies[0].include, [{ email: { email: 'a@b.co' } }, { email_domain: { domain: 'b.co' } }]);
});

test('the dispatcher routes live clients, and paused or unknown ones get a friendly page', async () => {
  const e = env();
  const hits = [];
  e.DISPATCHER = { get: name => ({ fetch: async r => { hits.push([name, new URL(r.url).pathname]); return new Response('client page'); } }) };
  await e.CLIENTS.put('client:acme', JSON.stringify({ slug: 'acme', status: 'active', scriptName: 'client-acme' }));
  const r = await dispatchWorker.fetch(new Request('https://acme.tree-test.example.dev/tests/x.json'), e);
  assert.equal(await r.text(), 'client page');
  assert.deepEqual(hits, [['client-acme', '/tests/x.json']]);

  await e.CLIENTS.put('client:acme', JSON.stringify({ slug: 'acme', status: 'paused', scriptName: 'client-acme' }));
  assert.equal((await dispatchWorker.fetch(new Request('https://acme.tree-test.example.dev/'), e)).status, 503);
  assert.equal((await dispatchWorker.fetch(new Request('https://nobody.tree-test.example.dev/'), e)).status, 404);
});

test('the admin API needs a sign-in and same-origin JSON for changes', async () => {
  const out = env({ ALLOW_NO_ACCESS: undefined, ACCESS_AUD: 'a' });
  assert.equal((await dispatchWorker.fetch(new Request('https://admin.tree-test.example.dev/api/clients'), out)).status, 401);
  const e = env();
  const list = await dispatchWorker.fetch(new Request('https://admin.tree-test.example.dev/api/clients'), e);
  assert.deepEqual((await list.json()).clients, []);
  const csrf = await dispatchWorker.fetch(new Request('https://admin.tree-test.example.dev/api/clients', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' }), e);
  assert.equal(csrf.status, 403);
  const bad = await dispatchWorker.fetch(new Request('https://admin.tree-test.example.dev/api/clients', { method: 'POST', headers: { origin: 'https://admin.tree-test.example.dev', 'content-type': 'application/json' }, body: '{"slug":"x"}' }), e);
  assert.equal(bad.status, 400);
  const page = await dispatchWorker.fetch(new Request('https://admin.tree-test.example.dev/'), e);
  assert.match(await page.text(), /Spin up a client app/);
});

test('Access tokens are checked: signature, audience, issuer and expiry', async () => {
  const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };
  const team = 'unit.cloudflareaccess.com';
  const fetcher = mockFetch([['GET', /cdn-cgi\/access\/certs/, () => ({ keys: [jwk] })]]);
  const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
  async function sign(payload, kid = 'k1') {
    const head = b64({ alg: 'RS256', kid }) + '.' + b64(payload);
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(head));
    return head + '.' + Buffer.from(sig).toString('base64url');
  }
  const now = Math.floor(Date.now() / 1000);
  const good = { aud: ['aud1'], iss: 'https://' + team, exp: now + 600, email: 'aj@example.com' };
  assert.deepEqual(await verifyAccessJwt(await sign(good), { team, aud: 'aud1', fetcher }), { email: 'aj@example.com', sub: '' });
  assert.equal(await verifyAccessJwt(await sign({ ...good, aud: ['other'] }), { team, aud: 'aud1', fetcher }), null);
  assert.equal(await verifyAccessJwt(await sign({ ...good, exp: now - 5 }), { team, aud: 'aud1', fetcher }), null);
  assert.equal(await verifyAccessJwt(await sign({ ...good, iss: 'https://evil' }), { team, aud: 'aud1', fetcher }), null);
  const t = await sign(good);
  assert.equal(await verifyAccessJwt(t.slice(0, -4) + 'AAAA', { team, aud: 'aud1', fetcher }), null);
});
