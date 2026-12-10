import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { buildAll } from '../client/publish-core.mjs';
import { sampleDump } from './helpers.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha = async s => createHash('sha256').update(s).digest('hex');

function runScript(scriptSource, withCore, dump) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-'));
  mkdirSync(join(dir, 'scripts')); mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'scripts', 'publish-tests.mjs'), scriptSource);
  if (withCore) { mkdirSync(join(dir, 'hosting', 'client'), { recursive: true }); copyFileSync(join(REPO, 'hosting', 'client', 'publish-core.mjs'), join(dir, 'hosting', 'client', 'publish-core.mjs')); }
  writeFileSync(join(dir, 'dump.json'), JSON.stringify(dump));
  let status = 0, stderr = '';
  try { execFileSync(process.execPath, [join(dir, 'scripts', 'publish-tests.mjs'), '--from', join(dir, 'dump.json')], { stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (e) { status = e.status; stderr = String(e.stderr); }
  const files = Object.fromEntries(readdirSync(join(dir, 'tests')).map(f => [f, readFileSync(join(dir, 'tests', f), 'utf8')]));
  return { status, stderr, files };
}

const oldSource = (() => { try { return execFileSync('git', ['show', 'origin/main:scripts/publish-tests.mjs'], { cwd: REPO, encoding: 'utf8' }); } catch { return null; } })();

test('the shared publish code writes the same files as the original script', { skip: !oldSource && 'no origin/main to compare with' }, () => {
  const before = runScript(oldSource, false, sampleDump());
  const after = runScript(readFileSync(join(REPO, 'scripts', 'publish-tests.mjs'), 'utf8'), true, sampleDump());
  assert.equal(before.status, 0, before.stderr);
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(Object.keys(after.files), ['library.json']);
  assert.deepEqual(after.files, before.files);
});

test('the original and shared code refuse the same broken test', { skip: !oldSource && 'no origin/main to compare with' }, () => {
  const dump = sampleDump();
  dump.tasks[0].fields['Correct answers'] = 'About';  // a section, not a page
  const before = runScript(oldSource, false, dump);
  const after = runScript(readFileSync(join(REPO, 'scripts', 'publish-tests.mjs'), 'utf8'), true, dump);
  assert.equal(before.status, 1); assert.equal(after.status, 1);
  assert.equal(after.stderr, before.stderr);
});

test('buildAll keeps answers out of the public file and returns them as secret data', async () => {
  const { built, bad } = await buildAll(sampleDump(), sha);
  assert.equal(bad.length, 0);
  const [b] = built;
  assert.ok(!JSON.stringify(b.out).toLowerCase().includes('correct'));
  assert.deepEqual(b.secret.answerKey, {
    recTASK0000000001: ['about > hours'],
    recTASK0000000002: ['borrow > holds', 'borrow > catalog']
  });
  assert.equal(b.secret.testRecordId, 'recTEST0000000001');
  assert.deepEqual(b.secret.inviteRecords, { INVT0000000001: 'recINVT0000000001' });
});

test('Shuffle task order is published only when ticked and there are at least 3 tasks', async () => {
  const dump = sampleDump();
  let [b] = (await buildAll(dump, sha)).built;
  assert.equal(b.out.shuffleTasks, undefined);
  dump.tests[0].fields['Shuffle task order'] = true;
  [b] = (await buildAll(dump, sha)).built;
  assert.equal(b.out.shuffleTasks, undefined, 'two tasks: nothing to shuffle once task 1 is fixed');
  dump.tasks.push({ id: 'recTASK0000000003', fields: { Test: ['recTEST0000000001'], Order: 3, Task: 'Contact us', 'Correct answers': 'About > Contact' } });
  [b] = (await buildAll(dump, sha)).built;
  assert.equal(b.out.shuffleTasks, true);
});
