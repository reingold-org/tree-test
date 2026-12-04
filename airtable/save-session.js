// Wayfinder: "Save tree test session (multi-test)" automation script.
// Runs in Airtable when the test page posts a finished session to the webhook.
// Kept in the repo for reference; the live copy lives in the Airtable automation.
//
// Input: body = the webhook's form fields (see index.html, sessionFormBody()).

const { body } = input.config();
const b = body || {};

const sessionsT = base.getTable('Sessions');
const testsT = base.getTable('Tests');
const tasksT = base.getTable('Tasks');
const invitesT = base.getTable('Invites');

const slug = String(b.test || '').trim().toLowerCase();
const isAdmin = String(b.admin || '') === 'yes';

// Path matching: "Home > Members > What Tier Am I?" == "members › what tier am i?"
function normPath(p, rootLabel) {
  const parts = String(p || '')
    .split(/\s*[>›]\s*/)
    .map(s => s.trim().replace(/\s+/g, ' ').toLowerCase())
    .filter(Boolean);
  if (parts.length && parts[0] === String(rootLabel || 'home').toLowerCase()) parts.shift();
  return parts.join(' > ');
}

// 1. The test this session belongs to
let test = null;
if (slug) {
  const q = await testsT.selectRecordsAsync({ fields: ['Slug'] });
  test = q.records.find(r => String(r.getCellValueAsString('Slug')).trim().toLowerCase() === slug) || null;
}

// 2. Correct answers for each of the test's tasks (never published; scored here)
const correctByTask = {};
if (test) {
  const q = await tasksT.selectRecordsAsync({ fields: ['Test', 'Correct answers'] });
  q.records.forEach(r => {
    const links = r.getCellValue('Test') || [];
    if (!links.some(l => l.id === test.id)) return;
    const lines = String(r.getCellValueAsString('Correct answers') || '').split(/\r?\n/);
    correctByTask[r.id] = new Set(lines.map(l => normPath(l)).filter(Boolean));
  });
}

let answers = [];
try { answers = JSON.parse(b.answers_json || '[]'); } catch (e) { answers = []; }
answers.forEach(a => {
  const set = correctByTask[a.task_id];
  if (set) a.correct = (a.skipped !== 'yes' && set.has(normPath(a.landed_path))) ? 'yes' : 'no';
});
const correctCount = answers.filter(a => a.correct === 'yes').length;

// 3. The invite, when the link carried a token
const token = String(b.invite_token || '').trim();
let invite = null;
if (token) {
  const q = await invitesT.selectRecordsAsync({ fields: ['Token', 'Test'] });
  invite = q.records.find(r =>
    r.getCellValueAsString('Token') === token &&
    (!test || (r.getCellValue('Test') || []).some(l => l.id === test.id))
  ) || null;
}

// 4. Possible repeat: an earlier non-admin session on the same test with the same
//    browser, invite token or panel ID. Flag only; nothing is rejected.
const reasons = [];
const browserId = String(b.browser_id || '').trim();
const panelId = String(b.panel_id || '').trim();
if (slug && !isAdmin) {
  const q = await sessionsT.selectRecordsAsync({
    fields: ['Session ID', 'Test slug', 'Browser ID', 'Invite token', 'Panel ID', 'Admin run', 'Screened out']
  });
  q.records.forEach(r => {
    if (String(r.getCellValueAsString('Test slug')).toLowerCase() !== slug) return;
    if (r.getCellValue('Admin run') || r.getCellValue('Screened out')) return;
    const sid = r.getCellValueAsString('Session ID');
    if (browserId && r.getCellValueAsString('Browser ID') === browserId) reasons.push('same browser as ' + sid);
    if (token && r.getCellValueAsString('Invite token') === token) reasons.push('same invite as ' + sid);
    if (panelId && r.getCellValueAsString('Panel ID') === panelId) reasons.push('same panel ID as ' + sid);
  });
}

function num(v) { const n = parseFloat(v); return isFinite(n) ? n : null; }

// 5. Screener answers: kept as JSON for the Results filter and as readable lines here.
let screener = [];
try { screener = JSON.parse(b.screener_json || '[]'); } catch (e) { screener = []; }
const screenerText = screener.map(x => `${x.question}: ${(x.answers || []).join('; ')}`).join('\n');
const screenedOut = String(b.screened_out || '') === 'yes';

const fields = {
  'Session ID': String(b.session_id || ''),
  'Submitted': b.submitted_at || new Date().toISOString(),
  'Study': String(b.study || ''),
  'Respondent': String(b.respondent || ''),
  'Tasks': num(b.tasks),
  'Correct': test ? correctCount : null,
  'Direct': num(b.direct),
  'Total time (s)': num(b.total_time_s),
  'Answers JSON': JSON.stringify(answers),
  'Test slug': slug,
  'Browser ID': browserId,
  'Invite token': token,
  'Panel ID': panelId,
  'Admin run': isAdmin,
  'Possible duplicate': reasons.length > 0,
  'Duplicate reason': reasons.slice(0, 5).join('; '),
  'Screener answers': screenerText,
  'Screener JSON': screener.length ? JSON.stringify(screener) : '',
  'Screened out': screenedOut
};
if (test) fields['Test'] = [{ id: test.id }];
if (invite) fields['Invite'] = [{ id: invite.id }];

const id = await sessionsT.createRecordAsync(fields);
console.log('Saved', id, test ? 'for ' + slug : '(no matching test: ' + slug + ')', reasons.length ? 'flagged' : '');
