import test from 'node:test';
import assert from 'node:assert/strict';
import dispatchWorker from '../dispatch/worker.mjs';
import { updateAllClients } from '../dispatch/clients.mjs';
import { CLIENT_VERSION } from '../dispatch/cloudflare.mjs';
import { parseJsonc, buildCiConfig } from '../scripts/ci-config.mjs';
import { MemoryKV, mockFetch } from './helpers.mjs';

function env(extra = {}) {
  return { CLIENTS: new MemoryKV(), HOST_PATTERN: '{client}.t.example.dev', ADMIN_HOST: 'admin.t.example.dev',
    CF_ACCOUNT_ID: 'acct', CF_API_TOKEN: 'cf', DISPATCH_NAMESPACE: 'tree-test', ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com', ...extra };
}
async function seed(e) {
  const base = { kvId: 'kv', airtableBaseId: 'appACME0000000001', accessAud: 'aud', queueMode: 'direct' };
  for (const [slug, status, version] of [['old', 'active', 'v0'], ['paused', 'paused', 'v0'], ['fresh', 'active', CLIENT_VERSION], ['gone', 'failed', 'v0']]) {
    await e.CLIENTS.put('client:' + slug, JSON.stringify({ ...base, slug, status, version, scriptName: 'client-' + slug, hostname: slug + '.t.example.dev' }));
  }
}
const uploads = () => mockFetch([['PUT', /\/workers\/dispatch\/namespaces\/tree-test\/scripts\/client-[a-z]+$/, () => ({ success: true, errors: [], result: {} })]]);

test('updateAllClients moves only live clients that are behind, keeping their secrets', async () => {
  const e = env(); await seed(e);
  const f = uploads();
  const results = await updateAllClients(e, { fetcher: f });
  assert.deepEqual(results.map(r => r.slug).sort(), ['old', 'paused']);
  assert.ok(results.every(r => r.ok));
  for (const c of f.calls) assert.deepEqual(JSON.parse(await c.body.get('metadata').text()).keep_bindings, ['secret_text']);
  assert.equal((await e.CLIENTS.get('client:old', { type: 'json' })).version, CLIENT_VERSION);
  assert.equal((await e.CLIENTS.get('client:gone', { type: 'json' })).version, 'v0');
});

test('the cron trigger updates clients only when AUTO_UPDATE_CLIENTS is "true"', async () => {
  const realFetch = globalThis.fetch;
  const f = uploads(); globalThis.fetch = f;
  try {
    for (const flag of [undefined, 'false', 'true']) {
      const e = env(flag === undefined ? {} : { AUTO_UPDATE_CLIENTS: flag }); await seed(e);
      const waits = [];
      const before = f.calls.length;
      await dispatchWorker.scheduled({}, e, { waitUntil: p => waits.push(p) });
      await Promise.all(waits);
      assert.equal(f.calls.length - before, flag === 'true' ? 2 : 0, 'flag ' + flag);
    }
  } finally { globalThis.fetch = realFetch; }
});

test('deploy config: comments and trailing commas go, route patterns stay, auto-update is switched on', () => {
  const text = `// header
  { "name": "tree-test-dispatch", "main": "worker.mjs", /* block */
    "dispatch_namespaces": [{ "binding": "DISPATCHER", "namespace": "tree-test" }],
    "kv_namespaces": [{ "binding": "CLIENTS", "id": "abc123" }],
    "routes": [{ "pattern": "*-treetest.example.dev/*", "zone_name": "example.dev" }, ],
    "vars": { "HOST_PATTERN": "{client}-treetest.example.dev", }, }`;
  assert.equal(parseJsonc(text).routes[0].pattern, '*-treetest.example.dev/*');
  const cfg = buildCiConfig(text);
  assert.equal(cfg.vars.AUTO_UPDATE_CLIENTS, 'true');
  assert.deepEqual(cfg.triggers.crons, ['*/5 * * * *']);
  assert.equal(buildCiConfig(text.replace('"vars": {', '"vars": { "AUTO_UPDATE_CLIENTS": "false",')).vars.AUTO_UPDATE_CLIENTS, 'false');
});

test('deploy config refuses an empty secret or leftover placeholders', () => {
  assert.throws(() => buildCiConfig(''), /empty/);
  assert.throws(() => buildCiConfig('{"name":"x","main":"w.mjs","dispatch_namespaces":[1],"kv_namespaces":[{"id":"REPLACE_ME_CLIENTS_KV_ID"}],"vars":{}}'), /REPLACE_ME_CLIENTS_KV_ID/);
  assert.throws(() => buildCiConfig('{"name":"x"}'), /missing/);
});
