// Cloudflare API calls the admin page makes to spin client apps up and down.
//
// env.CF_API_TOKEN         secret. Account permissions: Workers Scripts Edit, Workers KV Storage
//                          Edit, Queues Edit, Access: Apps and Policies Edit
// env.CF_ACCOUNT_ID
// env.DISPATCH_NAMESPACE   e.g. "tree-test"

import { CLIENT_MODULES, CLIENT_MAIN, CLIENT_VERSION } from './client-bundle.generated.mjs';

export const COMPATIBILITY_DATE = '2025-09-01';

export class CfError extends Error {
  constructor(step, status, errors) {
    super(`${step}: ${(errors || []).map(e => (e.code ? e.code + ' ' : '') + e.message).join('; ') || 'HTTP ' + status}`);
    this.step = step; this.status = status; this.errors = errors || [];
  }
}

export function cloudflare(env, fetcher = fetch) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}`;
  const ns = encodeURIComponent(env.DISPATCH_NAMESPACE);

  async function call(step, method, path, body, { allow404 = false } = {}) {
    const init = { method, headers: { Authorization: 'Bearer ' + env.CF_API_TOKEN } };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
    const r = await fetcher(base + path, init);
    if (allow404 && r.status === 404) return null;
    let j = null;
    try { j = await r.json(); } catch { /* not JSON */ }
    if (!r.ok || (j && j.success === false)) throw new CfError(step, r.status, j && j.errors);
    return j ? j.result : null;
  }

  return {
    createKv: title => call('Create KV namespace', 'POST', '/storage/kv/namespaces', { title }),
    deleteKv: id => call('Delete KV namespace', 'DELETE', `/storage/kv/namespaces/${id}`, undefined, { allow404: true }),

    createQueue: name => call('Create queue', 'POST', '/queues', { queue_name: name }),
    deleteQueue: id => call('Delete queue', 'DELETE', `/queues/${id}`, undefined, { allow404: true }),
    addQueueConsumer: (queueId, scriptName, dlqName) => call('Connect queue to client Worker', 'POST', `/queues/${queueId}/consumers`, {
      script_name: scriptName,
      type: 'worker',
      dead_letter_queue: dlqName,
      // One batch at a time keeps a client's writes under Airtable's 5 requests/second.
      settings: { batch_size: 10, max_retries: 10, max_wait_time_ms: 5000, max_concurrency: 1 }
    }),

    createAccessApp: spec => call('Create Access app', 'POST', '/access/apps', accessAppBody(spec)),
    updateAccessApp: (id, spec) => call('Update Access app', 'PUT', `/access/apps/${id}`, accessAppBody(spec)),
    deleteAccessApp: id => call('Delete Access app', 'DELETE', `/access/apps/${id}`, undefined, { allow404: true }),

    uploadClientScript: (scriptName, bindings, { keepSecrets = false } = {}) => {
      const metadata = {
        main_module: CLIENT_MAIN,
        compatibility_date: COMPATIBILITY_DATE,
        bindings,
        tags: ['tree-test', 'tree-test-' + CLIENT_VERSION]
      };
      if (keepSecrets) metadata.keep_bindings = ['secret_text'];
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      for (const m of CLIENT_MODULES) form.append(m.name, new Blob([m.content], { type: m.type }), m.name);
      return call('Upload client Worker', 'PUT', `/workers/dispatch/namespaces/${ns}/scripts/${encodeURIComponent(scriptName)}`, form);
    },
    putClientSecret: (scriptName, name, text) => call('Set client secret', 'PUT',
      `/workers/dispatch/namespaces/${ns}/scripts/${encodeURIComponent(scriptName)}/secrets`, { name, text, type: 'secret_text' }),
    deleteClientScript: scriptName => call('Delete client Worker', 'DELETE',
      `/workers/dispatch/namespaces/${ns}/scripts/${encodeURIComponent(scriptName)}?force=true`, undefined, { allow404: true })
  };
}

// Access guards only the researcher paths; participant links stay public.
export function accessAppBody({ name, hostname, emails = [], domains = [], sessionDuration = '24h' }) {
  const include = [
    ...emails.map(email => ({ email: { email } })),
    ...domains.map(domain => ({ email_domain: { domain } }))
  ];
  return {
    name,
    type: 'self_hosted',
    domain: `${hostname}/admin`,
    destinations: [
      { type: 'public', uri: `${hostname}/admin` },
      { type: 'public', uri: `${hostname}/api/admin` }
    ],
    session_duration: sessionDuration,
    app_launcher_visible: false,
    policies: [{ name: 'Researchers', decision: 'allow', include, precedence: 1 }]
  };
}

// Everything the client Worker is bound to, from its registry record. The Airtable token is
// a secret: sent once at provisioning (or rotation), then kept with keep_bindings.
export function clientBindings(client, env, airtableToken) {
  const b = [
    { type: 'kv_namespace', name: 'TESTS', namespace_id: client.kvId },
    { type: 'plain_text', name: 'AIRTABLE_BASE_ID', text: client.airtableBaseId },
    { type: 'plain_text', name: 'ACCESS_TEAM_DOMAIN', text: env.ACCESS_TEAM_DOMAIN },
    { type: 'plain_text', name: 'ACCESS_AUD', text: client.accessAud }
  ];
  if (client.queueName && client.queueMode === 'queue') b.push({ type: 'queue', name: 'SESSIONS_QUEUE', queue_name: client.queueName });
  if (client.defaultTest) b.push({ type: 'plain_text', name: 'DEFAULT_TEST', text: client.defaultTest });
  if (client.airtableTables) b.push({ type: 'plain_text', name: 'AIRTABLE_TABLES', text: JSON.stringify(client.airtableTables) });
  if (airtableToken) b.push({ type: 'secret_text', name: 'AIRTABLE_TOKEN', text: airtableToken });
  return b;
}

export { CLIENT_VERSION };
