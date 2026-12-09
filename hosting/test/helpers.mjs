// In-memory stand-ins for KV, Queues and fetch.
export class MemoryKV {
  constructor() { this.map = new Map(); }
  async get(k, opts) { const v = this.map.get(k); if (v == null) return null; return (opts === 'json' || (opts && opts.type === 'json')) ? JSON.parse(v) : v; }
  async put(k, v) { this.map.set(k, String(v)); }
  async delete(k) { this.map.delete(k); }
  async list({ prefix = '' } = {}) { return { keys: [...this.map.keys()].filter(k => k.startsWith(prefix)).sort().map(name => ({ name })), list_complete: true }; }
}
export class MemoryQueue {
  constructor() { this.sent = []; }
  async send(body) { this.sent.push(body); }
}
// routes: [ [method, regex, (req, match) => Response | object] ]; records every call.
export function mockFetch(routes) {
  const calls = [];
  const fn = async (input, init = {}) => {
    const req = new Request(input, init);
    const body = init.body instanceof FormData ? init.body : (init.body ? JSON.parse(init.body) : undefined);
    calls.push({ method: req.method, url: req.url, body, headers: req.headers });
    for (const [method, re, handler] of routes) {
      const m = req.url.match(re);
      if (m && method === req.method) {
        const out = await handler(req, m, body);
        return out instanceof Response ? out : Response.json(out);
      }
    }
    return Response.json({ error: 'no mock for ' + req.method + ' ' + req.url }, { status: 599 });
  };
  fn.calls = calls;
  return fn;
}
export const rec = (id, fields) => ({ id, fields });
// A small valid dump: one Live test with two tasks, an invite and a screener question.
export function sampleDump() {
  return {
    tests: [
      rec('recTEST0000000001', { Name: 'Library nav', Slug: 'library', Status: 'Live', 'Participant title': 'Library website', Intro: 'Hi',
        Tree: 'Borrow\n  Catalog\n  Holds\nAbout\n  Hours\n  Contact', 'Utility links': 'Sign in', 'Repeat protection': 'Invite tokens' }),
      rec('recTEST0000000002', { Name: 'Draft one', Slug: 'draft', Status: 'Draft', Tree: 'A' })
    ],
    tasks: [
      rec('recTASK0000000001', { Test: ['recTEST0000000001'], Order: 1, Task: 'Find opening hours', 'Correct answers': 'About > Hours' }),
      rec('recTASK0000000002', { Test: ['recTEST0000000001'], Order: 2, Task: 'Place a hold', 'Correct answers': 'Home > Borrow > Holds\nBorrow > Catalog' })
    ],
    invites: [rec('recINVT0000000001', { Test: ['recTEST0000000001'], Invitee: 'p1' })],
    screener: [rec('recSCRN0000000001', { Test: ['recTEST0000000001'], Order: 1, Question: 'Do you live here?', 'Answer type': 'Pick one', Options: 'Yes\nNo', 'Screen out': 'No' })]
  };
}
