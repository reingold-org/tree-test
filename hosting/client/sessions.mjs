// Turning a participant's finished session into an Airtable Sessions record.
// This is the hosted version of airtable/save-session.js: same fields, same scoring,
// same repeat flags (flag only, never reject). It runs in the client Worker, so it
// reads the answer key and invite records that publish stored in KV, not Airtable.

const MAX_BODY = 100_000; // bytes; the page's keepalive posts are capped at 64 KB anyway

// "Home > Members > What Tier Am I?" == "members › what tier am i?"
export function normPath(p, rootLabel = 'home') {
  const parts = String(p || '')
    .split(/\s*[>›]\s*/)
    .map(s => s.trim().replace(/\s+/g, ' ').toLowerCase())
    .filter(Boolean);
  if (parts.length && parts[0] === String(rootLabel || 'home').toLowerCase()) parts.shift();
  return parts.join(' > ');
}

const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
const text = (v, max = 500) => String(v == null ? '' : v).slice(0, max);
const json = (v, fallback) => { try { const x = JSON.parse(v || ''); return x == null ? fallback : x; } catch { return fallback; } };

// The page posts form-encoded (sessionFormBody() in index.html). JSON is accepted too.
export async function readSessionBody(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY) throw new HttpError(413, 'Session is too large.');
  const raw = await request.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, 'Session is too large.');
  const type = request.headers.get('content-type') || '';
  if (type.includes('application/json')) {
    const b = json(raw, null);
    if (!b || typeof b !== 'object') throw new HttpError(400, 'Body is not valid JSON.');
    return b;
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// secret = what publish stored for this test: { testRecordId, rootLabel, answerKey, inviteRecords }
// seen   = { browser, invite, panel }: earlier session IDs with the same keys (from KV), or ''.
export function buildSessionFields(b, secret, seen = {}) {
  const slug = text(b.test, 64).trim().toLowerCase();
  const isAdmin = String(b.admin || '') === 'yes';
  const rootLabel = secret ? secret.rootLabel : 'home';

  let answers = json(b.answers_json, []);
  if (!Array.isArray(answers)) answers = [];
  if (secret) {
    answers.forEach(a => {
      const key = secret.answerKey[a && a.task_id];
      if (!key) return;
      a.correct = (a.skipped !== 'yes' && key.includes(normPath(a.landed_path, rootLabel))) ? 'yes' : 'no';
    });
  }
  const correctCount = answers.filter(a => a && a.correct === 'yes').length;

  let screener = json(b.screener_json, []);
  if (!Array.isArray(screener)) screener = [];
  const screenerText = screener.map(x => `${x && x.question}: ${((x && x.answers) || []).join('; ')}`).join('\n');

  const token = text(b.invite_token, 64).trim();
  const reasons = [];
  if (!isAdmin) {
    if (seen.browser) reasons.push('same browser as ' + seen.browser);
    if (seen.invite) reasons.push('same invite as ' + seen.invite);
    if (seen.panel) reasons.push('same panel ID as ' + seen.panel);
  }

  const fields = {
    'Session ID': text(b.session_id, 64),
    'Submitted': text(b.submitted_at, 40) || new Date().toISOString(),
    'Study': text(b.study),
    'Respondent': text(b.respondent),
    'Tasks': num(b.tasks),
    'Correct': secret ? correctCount : null,
    'Direct': num(b.direct),
    'Total time (s)': num(b.total_time_s),
    'Answers JSON': JSON.stringify(answers),
    'Test slug': slug,
    'Browser ID': text(b.browser_id, 64).trim(),
    'Invite token': token,
    'Panel ID': text(b.panel_id, 200).trim(),
    'Admin run': isAdmin,
    'Possible duplicate': reasons.length > 0,
    'Duplicate reason': reasons.slice(0, 5).join('; '),
    'Screener answers': screenerText,
    'Screener JSON': screener.length ? JSON.stringify(screener) : '',
    'Screened out': String(b.screened_out || '') === 'yes'
  };
  if (secret && secret.testRecordId) fields['Test'] = [secret.testRecordId];
  const inviteRecord = token && secret && secret.inviteRecords[token];
  if (inviteRecord) fields['Invite'] = [inviteRecord];
  return fields;
}

// KV keys for repeat flagging. KV is eventually consistent across locations, which is
// fine here: repeats are only flagged, as they are today.
export function repeatKeys(slug, b) {
  const keys = {};
  const browser = String(b.browser_id || '').trim();
  const invite = String(b.invite_token || '').trim();
  const panel = String(b.panel_id || '').trim();
  if (browser) keys.browser = `seen:${slug}:b:${browser.slice(0, 64)}`;
  if (invite) keys.invite = `seen:${slug}:t:${invite.slice(0, 64)}`;
  if (panel) keys.panel = `seen:${slug}:p:${panel.slice(0, 200)}`;
  return keys;
}
