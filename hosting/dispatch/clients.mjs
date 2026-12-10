// Spinning client apps up and down. Each client's record lives in the CLIENTS KV namespace
// (key "client:<slug>"), never in the repo. Every step that creates something is written to
// the record as soon as it succeeds, so a failed spin-up can be finished or torn down cleanly.

import { cloudflare, clientBindings, CLIENT_VERSION } from './cloudflare.mjs';

export const RESERVED = new Set(['admin', 'www', 'api', 'app', 'apps', 'mail', 'static', 'assets', 'tree-test', 'treetest']);
export const CLIENT_SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const BASE_ID_RE = /^app[A-Za-z0-9]{14}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_RE = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const TEST_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function hostnameFor(slug, env) { return env.HOST_PATTERN.replace('{client}', slug); }
export function scriptNameFor(slug) { return 'client-' + slug; }

// "{client}.tree-test.reingold.dev" -> "acme" for "acme.tree-test.reingold.dev", else null.
export function clientFromHost(host, pattern) {
  const [pre, post] = String(pattern).split('{client}');
  host = String(host || '').toLowerCase().replace(/:\d+$/, '');
  if (post === undefined || !host.startsWith(pre) || !host.endsWith(post)) return null;
  const slug = host.slice(pre.length, host.length - post.length);
  return CLIENT_SLUG_RE.test(slug) && !RESERVED.has(slug) ? slug : null;
}

export async function getClient(env, slug) {
  return env.CLIENTS.get('client:' + slug, { type: 'json' });
}
async function saveClient(env, c) {
  c.updatedAt = new Date().toISOString();
  await env.CLIENTS.put('client:' + c.slug, JSON.stringify(c));
  return c;
}
export async function listClients(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.CLIENTS.list({ prefix: 'client:', cursor });
    const recs = await Promise.all(page.keys.map(k => env.CLIENTS.get(k.name, { type: 'json' })));
    out.push(...recs.filter(Boolean));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

// What the admin page shows: no secrets (the registry never holds the Airtable token anyway).
export function publicView(c, env) {
  return {
    slug: c.slug, name: c.name, hostname: c.hostname, url: 'https://' + c.hostname,
    status: c.status, version: c.version, upToDate: c.version === CLIENT_VERSION,
    airtableBaseId: c.airtableBaseId, defaultTest: c.defaultTest || '',
    emails: c.emails || [], domains: c.domains || [], queueMode: c.queueMode,
    warning: c.warning || '', lastError: c.lastError || '',
    createdAt: c.createdAt, createdBy: c.createdBy, updatedAt: c.updatedAt
  };
}

export class InputError extends Error {}

function parseList(v, re, label) {
  const items = (Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map(x => String(x).trim().toLowerCase()).filter(Boolean);
  const bad = items.filter(x => !re.test(x));
  if (bad.length) throw new InputError(`${label} not valid: ${bad.join(', ')}`);
  return [...new Set(items)];
}
export function parseAccess(input) {
  const emails = parseList(input.emails, EMAIL_RE, 'Email addresses');
  const domains = parseList(input.domains, DOMAIN_RE, 'Email domains');
  if (!emails.length && !domains.length) throw new InputError('Add at least one email address or email domain that may open Setup and Results.');
  return { emails, domains };
}

export function validateNewClient(input) {
  const slug = String(input.slug || '').trim().toLowerCase();
  if (!CLIENT_SLUG_RE.test(slug)) throw new InputError('Web address name: 3 to 32 lowercase letters, numbers and dashes, starting with a letter.');
  if (RESERVED.has(slug)) throw new InputError(`"${slug}" is reserved. Pick another name.`);
  const name = String(input.name || '').trim().slice(0, 100) || slug;
  const airtableBaseId = String(input.airtableBaseId || '').trim();
  if (!BASE_ID_RE.test(airtableBaseId)) throw new InputError('Airtable base ID looks like "app" followed by 14 letters and numbers.');
  const airtableToken = String(input.airtableToken || '').trim();
  if (!/^pat[A-Za-z0-9.]{20,}$/.test(airtableToken)) throw new InputError('Paste an Airtable personal access token (it starts with "pat").');
  const defaultTest = String(input.defaultTest || '').trim().toLowerCase();
  if (defaultTest && !TEST_SLUG_RE.test(defaultTest)) throw new InputError('Default test must be a test slug (lowercase letters, numbers, dashes).');
  return { slug, name, airtableBaseId, airtableToken, defaultTest, ...parseAccess(input) };
}

// Checks the token can read this base before anything is created on Cloudflare.
export async function checkAirtable(baseId, token, fetcher = fetch) {
  const r = await fetcher(`https://api.airtable.com/v0/${baseId}/Tests?pageSize=1`, { headers: { Authorization: 'Bearer ' + token } });
  if (r.ok) return;
  if (r.status === 401 || r.status === 403 || r.status === 404) throw new InputError(`That Airtable token can't read a "Tests" table in base ${baseId}. Check the base ID, that the base was copied from the Wayfinder template, and that the token has data.records:read and data.records:write on it.`);
  throw new InputError(`Couldn't check Airtable (HTTP ${r.status}). Try again.`);
}

/* ---------- spin up ---------- */

export async function provisionClient(env, input, who, { fetcher = fetch } = {}) {
  const v = validateNewClient(input);
  if (await getClient(env, v.slug)) throw new InputError(`A client called "${v.slug}" already exists.`);
  await checkAirtable(v.airtableBaseId, v.airtableToken, fetcher);

  const cf = cloudflare(env, fetcher);
  const prefix = 'tree-test-' + v.slug;
  const c = await saveClient(env, {
    slug: v.slug, name: v.name, hostname: hostnameFor(v.slug, env), scriptName: scriptNameFor(v.slug),
    airtableBaseId: v.airtableBaseId, defaultTest: v.defaultTest, emails: v.emails, domains: v.domains,
    status: 'provisioning', createdAt: new Date().toISOString(), createdBy: who, version: null, queueMode: 'none'
  });

  try {
    c.kvId = (await cf.createKv(prefix)).id; await saveClient(env, c);

    const q = await cf.createQueue(prefix + '-sessions');
    c.queueId = q.queue_id; c.queueName = q.queue_name || prefix + '-sessions'; await saveClient(env, c);
    const dlq = await cf.createQueue(prefix + '-sessions-failed');
    c.dlqId = dlq.queue_id; c.dlqName = dlq.queue_name || prefix + '-sessions-failed'; await saveClient(env, c);

    const app = await cf.createAccessApp({ name: `Tree test: ${c.name}`, hostname: c.hostname, emails: c.emails, domains: c.domains });
    c.accessAppId = app.id; c.accessAud = app.aud; await saveClient(env, c);

    // Upload first without the queue (a consumer needs the script to exist), then connect it.
    await cf.uploadClientScript(c.scriptName, clientBindings(c, env, v.airtableToken));
    c.version = CLIENT_VERSION; await saveClient(env, c);
    try {
      await cf.addQueueConsumer(c.queueId, c.scriptName, c.dlqName);
      c.queueMode = 'queue';
      await cf.uploadClientScript(c.scriptName, clientBindings(c, env), { keepSecrets: true });
    } catch (err) {
      // Without a consumer the Worker writes each session straight to Airtable, which is fine
      // for normal traffic; bursts may see Retry screens. Shown on the admin page.
      c.queueMode = 'direct';
      c.warning = 'Sessions are written straight to Airtable because the queue could not be connected: ' + err.message;
    }

    c.status = 'active'; c.lastError = '';
    return saveClient(env, c);
  } catch (err) {
    c.status = 'failed'; c.lastError = err.message;
    await saveClient(env, c);
    throw err;
  }
}

/* ---------- day-to-day changes ---------- */

export async function setPaused(env, slug, paused) {
  const c = await mustGet(env, slug);
  if (!['active', 'paused'].includes(c.status)) throw new InputError(`"${slug}" is ${c.status}; it can't be ${paused ? 'paused' : 'resumed'}.`);
  c.status = paused ? 'paused' : 'active';
  return saveClient(env, c);
}

export async function redeployClient(env, slug, { fetcher = fetch } = {}) {
  const c = await mustGet(env, slug);
  if (!['active', 'paused'].includes(c.status)) throw new InputError(`"${slug}" is ${c.status}; finish or delete it first.`);
  await cloudflare(env, fetcher).uploadClientScript(c.scriptName, clientBindings(c, env), { keepSecrets: true });
  c.version = CLIENT_VERSION;
  return saveClient(env, c);
}

// Moves every live client that's behind onto the code this dispatch Worker was deployed with.
// Used by the admin page's "Update N clients" button and, when AUTO_UPDATE_CLIENTS is "true",
// by the scheduled trigger, so a merge that redeploys the dispatch Worker reaches every client.
export async function updateAllClients(env, { fetcher = fetch } = {}) {
  const results = [];
  for (const c of await listClients(env)) {
    if (!['active', 'paused'].includes(c.status) || c.version === CLIENT_VERSION) continue;
    try { await redeployClient(env, c.slug, { fetcher }); results.push({ slug: c.slug, ok: true }); }
    catch (err) { results.push({ slug: c.slug, ok: false, error: err.message }); }
  }
  return results;
}

export async function updateClient(env, slug, input, { fetcher = fetch } = {}) {
  const c = await mustGet(env, slug);
  const cf = cloudflare(env, fetcher);
  if (input.name !== undefined) c.name = String(input.name).trim().slice(0, 100) || c.slug;
  if (input.emails !== undefined || input.domains !== undefined) {
    const a = parseAccess({ emails: input.emails ?? c.emails, domains: input.domains ?? c.domains });
    await cf.updateAccessApp(c.accessAppId, { name: `Tree test: ${c.name}`, hostname: c.hostname, ...a });
    c.emails = a.emails; c.domains = a.domains;
  }
  let redeploy = false;
  if (input.defaultTest !== undefined) {
    const d = String(input.defaultTest).trim().toLowerCase();
    if (d && !TEST_SLUG_RE.test(d)) throw new InputError('Default test must be a test slug.');
    c.defaultTest = d; redeploy = true;
  }
  if (input.airtableToken) {
    const token = String(input.airtableToken).trim();
    await checkAirtable(c.airtableBaseId, token, fetcher);
    await cf.putClientSecret(c.scriptName, 'AIRTABLE_TOKEN', token);
  }
  if (redeploy) { await cf.uploadClientScript(c.scriptName, clientBindings(c, env), { keepSecrets: true }); c.version = CLIENT_VERSION; }
  return saveClient(env, c);
}

/* ---------- spin down for good ---------- */

// Removes the Worker, its KV, queues and Access app. The client's Airtable base (tests and
// every session) is left alone: delete it in Airtable if that's wanted.
export async function deleteClient(env, slug, confirm, { fetcher = fetch } = {}) {
  const c = await mustGet(env, slug);
  if (confirm !== slug) throw new InputError(`Type "${slug}" to confirm.`);
  const cf = cloudflare(env, fetcher);
  c.status = 'deleting'; await saveClient(env, c);
  try {
    if (c.scriptName) await cf.deleteClientScript(c.scriptName);
    if (c.queueId) { await cf.deleteQueue(c.queueId); delete c.queueId; await saveClient(env, c); }
    if (c.dlqId) { await cf.deleteQueue(c.dlqId); delete c.dlqId; await saveClient(env, c); }
    if (c.accessAppId) { await cf.deleteAccessApp(c.accessAppId); delete c.accessAppId; await saveClient(env, c); }
    if (c.kvId) { await cf.deleteKv(c.kvId); delete c.kvId; await saveClient(env, c); }
  } catch (err) {
    c.status = 'failed'; c.lastError = 'Delete stopped: ' + err.message;
    await saveClient(env, c);
    throw err;
  }
  await env.CLIENTS.delete('client:' + slug);
}

async function mustGet(env, slug) {
  const c = await getClient(env, slug);
  if (!c) throw new InputError(`No client called "${slug}".`);
  return c;
}
