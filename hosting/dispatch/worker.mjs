// Wayfinder dispatch Worker: the one Worker on the account's own routes.
//
//   <client>.<HOST_PATTERN>  -> that client's Worker in the dispatch namespace
//   ADMIN_HOST               -> the admin page and its API (behind Cloudflare Access)
//
// Bindings (wrangler.jsonc; secrets with `wrangler secret put`):
//   DISPATCHER           dispatch namespace binding
//   CLIENTS              KV namespace: one record per client
//   HOST_PATTERN         e.g. "{client}.tree-test.reingold.dev" or "{client}-treetest.reingold.dev"
//   ADMIN_HOST           e.g. "admin.tree-test.reingold.dev"
//   ACCESS_TEAM_DOMAIN   e.g. "reingold.cloudflareaccess.com"
//   ACCESS_AUD           audience tag of the Access app that guards ADMIN_HOST
//   CF_ACCOUNT_ID, DISPATCH_NAMESPACE, CF_API_TOKEN (secret)   see cloudflare.mjs
//   AUTO_UPDATE_CLIENTS  "true": the cron trigger moves clients onto new code by itself

import ADMIN_PAGE from './admin.html';
import { accessIdentity } from '../client/access.mjs';
import { CLIENT_VERSION } from './cloudflare.mjs';
import {
  clientFromHost, getClient, listClients, publicView, provisionClient, setPaused,
  redeployClient, updateClient, updateAllClients, deleteClient, InputError
} from './clients.mjs';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();
    if (host === String(env.ADMIN_HOST).toLowerCase()) return admin(request, env, url);
    return dispatch(request, env, host);
  },

  // Cron trigger (wrangler.jsonc "triggers"). With AUTO_UPDATE_CLIENTS = "true", clients still on
  // older code are updated a few minutes after the dispatch Worker is deployed. Nothing to do
  // otherwise, so most runs only list the registry.
  async scheduled(event, env, ctx) {
    if (String(env.AUTO_UPDATE_CLIENTS || '') !== 'true') return;
    ctx.waitUntil(updateAllClients(env).then(results => {
      if (results.length) console.log('Auto-updated clients to ' + CLIENT_VERSION, JSON.stringify(results));
      const bad = results.filter(r => !r.ok);
      if (bad.length) console.error('Some client updates failed', JSON.stringify(bad));
    }));
  }
};

/* ---------- client sites ---------- */

async function dispatch(request, env, host) {
  const slug = clientFromHost(host, env.HOST_PATTERN);
  if (!slug) return page(404, 'Not found', 'There’s no tree test at this address.');
  const c = await env.CLIENTS.get('client:' + slug, { type: 'json', cacheTtl: 30 });
  if (!c || c.status === 'provisioning' || c.status === 'failed' || c.status === 'deleting') return page(404, 'Not found', 'There’s no tree test at this address.');
  if (c.status === 'paused') return page(503, 'Not available', 'This study isn’t available right now. Please check back later.');
  try {
    const worker = env.DISPATCHER.get(c.scriptName, {}, { limits: { cpuMs: 50, subRequests: 60 } });
    return await worker.fetch(request);
  } catch (err) {
    if (String(err && err.message).startsWith('Worker not found')) return page(404, 'Not found', 'There’s no tree test at this address.');
    console.error('Dispatch failed for', slug, err && err.stack || err);
    return page(502, 'Something went wrong', 'The study couldn’t load. Please try again in a moment.');
  }
}

function page(status, title, message) {
  const esc = s => s.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;color:#1f2a2e;background:#f7f5ef;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:32rem;padding:2rem;background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.1)}h1{font-size:1.4rem;margin:0 0 .5rem}</style>
</head><body><main><h1>${esc(title)}</h1><p>${esc(message)}</p></main></body></html>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

/* ---------- admin ---------- */

async function admin(request, env, url) {
  const who = await accessIdentity(request, env);
  if (!who) return json({ error: 'Sign in through Cloudflare Access.' }, 401);

  if (url.pathname === '/' || url.pathname === '/index.html') {
    return new Response(ADMIN_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' } });
  }
  if (!url.pathname.startsWith('/api/')) return json({ error: 'Not found.' }, 404);

  // Changes only from the admin page itself.
  if (request.method !== 'GET') {
    const origin = request.headers.get('origin');
    if (origin !== url.origin || !(request.headers.get('content-type') || '').includes('application/json')) return json({ error: 'Forbidden.' }, 403);
  }

  try {
    const parts = url.pathname.split('/').filter(Boolean); // ["api", "clients", slug?, action?]
    const body = request.method === 'GET' ? {} : await request.json().catch(() => ({}));

    if (parts[1] === 'me' && request.method === 'GET') return json({ email: who.email, version: CLIENT_VERSION, hostPattern: env.HOST_PATTERN });

    if (parts[1] === 'clients' && parts.length === 2) {
      if (request.method === 'GET') return json({ clients: (await listClients(env)).map(c => publicView(c, env)), version: CLIENT_VERSION });
      if (request.method === 'POST') return json({ client: publicView(await provisionClient(env, body, who.email), env) }, 201);
    }
    if (parts[1] === 'clients' && parts[2] === '_update-all' && request.method === 'POST') {
      return json({ results: await updateAllClients(env) });
    }
    if (parts[1] === 'clients' && parts[2]) {
      const slug = parts[2];
      const action = parts[3] || '';
      if (!action && request.method === 'GET') {
        const c = await getClient(env, slug);
        return c ? json({ client: publicView(c, env) }) : json({ error: 'Not found.' }, 404);
      }
      if (!action && request.method === 'PATCH') return json({ client: publicView(await updateClient(env, slug, body), env) });
      if (!action && request.method === 'DELETE') { await deleteClient(env, slug, body.confirm); return json({ ok: true }); }
      if (action === 'pause' && request.method === 'POST') return json({ client: publicView(await setPaused(env, slug, true), env) });
      if (action === 'resume' && request.method === 'POST') return json({ client: publicView(await setPaused(env, slug, false), env) });
      if (action === 'redeploy' && request.method === 'POST') return json({ client: publicView(await redeployClient(env, slug), env) });
    }
    return json({ error: 'Not found.' }, 404);
  } catch (err) {
    if (err instanceof InputError) return json({ error: err.message }, 400);
    console.error('Admin action failed', err && err.stack || err);
    return json({ error: err.message || 'Something went wrong.' }, 502);
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}
