// Builds the public test files from Airtable records. Shared by scripts/publish-tests.mjs
// (GitHub Pages) and the hosted client Worker (hosting/client), so both publish the same way.
// No Node or Workers imports here: callers pass in an async sha256(text) -> hex function.

const fnv = s => { let h = 0x811c9dc5; for (const c of s) { h ^= c.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(36); };
export const norm = p => String(p || '').split(/\s*[>›]\s*/).map(x => x.trim().replace(/\s+/g, ' ').toLowerCase()).filter(Boolean);
export const str = v => Array.isArray(v) ? v.join(', ') : (v == null ? '' : String(v));
export const links = v => (Array.isArray(v) ? v : []).map(x => typeof x === 'string' ? x : x && x.id).filter(Boolean);

// "Members\n  My Benefits\n    What Tier Am I?" -> nested tree under Home.
// fieldName labels problems ("Tree" or "Utility links"); pass an existing root to add to it.
export function parseTree(text, problems, fieldName = 'Tree', root = { id: 'root', label: 'Home', children: [] }) {
  const stack = [{ node: root, depth: -1 }];
  const added = [];
  String(text || '').split(/\r?\n/).forEach((raw, n) => {
    if (!raw.trim()) return;
    const indent = raw.replace(/\t/g, '  ').match(/^ */)[0].length;
    const depth = Math.floor(indent / 2);
    const label = raw.trim().replace(/^[-*•]\s+/, '');
    while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
    const parent = stack[stack.length - 1];
    if (depth > parent.depth + 1) problems.push(`${fieldName} line ${n + 1} ("${label}") is indented more than one level past the line above it.`);
    const path = [...stack.slice(1).map(s => s.node.label), label].join(' > ');
    const node = { id: 'n_' + fnv(path.toLowerCase()), label, children: [] };
    if (parent.node.children.some(c => c.label.toLowerCase() === label.toLowerCase())) problems.push(`"${path}" appears twice${fieldName === 'Tree' ? ' in the tree' : ' (in Tree and Utility links, or twice in Utility links)'}.`);
    parent.node.children.push(node);
    if (parent.node === root) added.push(node);
    stack.push({ node, depth });
  });
  if (fieldName === 'Tree' && !root.children.length) problems.push('The Tree field is empty.');
  return { root, added };
}

export function findByPath(tree, parts) {
  let node = tree;
  if (parts[0] === tree.label.toLowerCase()) parts = parts.slice(1);
  for (const p of parts) {
    node = (node.children || []).find(c => c.label.toLowerCase() === p);
    if (!node) return null;
  }
  return node === tree ? null : node;
}

export async function buildTest(test, allTasks, allInvites, allScreener, sha256) {
  const f = test.fields;
  const problems = [];
  const slug = str(f['Slug']).trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) problems.push(`Slug "${slug}" must be lowercase letters, numbers and dashes.`);
  const tree = parseTree(f['Tree'], problems).root;
  // Utility links (header links like Careers or Sign in): top-level items marked utility, which the
  // page shows smaller, apart from the main menu, on every level. Same outline format as Tree.
  parseTree(f['Utility links'], problems, 'Utility links', tree).added.forEach(n => { n.utility = true; });

  const tasks = allTasks
    .filter(t => links(t.fields['Test']).includes(test.id))
    .sort((a, b) => (a.fields['Order'] ?? 1e9) - (b.fields['Order'] ?? 1e9));
  if (!tasks.length) problems.push('No tasks are linked to this test.');
  tasks.forEach((t, i) => {
    const label = `Task ${t.fields['Order'] ?? i + 1}`;
    if (!str(t.fields['Task']).trim()) problems.push(`${label} has no wording.`);
    const lines = str(t.fields['Correct answers']).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) problems.push(`${label} has no correct answer.`);
    lines.forEach(l => {
      const node = findByPath(tree, norm(l));
      if (!node) problems.push(`${label}: correct answer "${l}" isn't a page in the Tree (check spelling and the " > " between levels).`);
      else if (node.children.length) problems.push(`${label}: correct answer "${l}" is a section, not a page participants can pick. Use one of the pages under it.`);
    });
  });

  const modeName = str(f['Repeat protection']) || 'Open link';
  const mode = { 'Open link': 'open', 'Invite tokens': 'tokens', 'Panel ID': 'panel' }[modeName] || 'open';
  const repeatProtection = { mode };
  if (mode === 'panel') {
    repeatProtection.panelParam = str(f['Panel ID parameter']).trim();
    if (!repeatProtection.panelParam) problems.push('Repeat protection is Panel ID but "Panel ID parameter" is empty.');
  }
  if (mode === 'tokens') {
    const tokens = allInvites
      .filter(inv => links(inv.fields['Test']).includes(test.id))
      .map(inv => inv.id.replace(/^rec/, ''));
    if (!tokens.length) problems.push('Repeat protection is Invite tokens but no Invites are linked to this test.');
    repeatProtection.tokenHashes = (await Promise.all(tokens.map(async t => (await sha256(`${slug}:${t}`)).slice(0, 24)))).sort();
  }

  // Participant questions (the Screener table), in three sections:
  //   qualify: first page; a Screen out answer ends the study on the screen-out page
  //   about:   after qualifying, info only
  //   after:   follow-up questions once the tasks are done
  // A blank Section means qualify when Screen out is filled in, otherwise about.
  const SECTIONS = { 'Qualifying': 'qualify', 'About you': 'about', 'After the tasks': 'after' };
  const TYPES = { 'Pick one': 'one', 'Pick any': 'any', 'Short answer': 'text' };
  const screener = allScreener
    .filter(q => links(q.fields['Test']).includes(test.id))
    .sort((a, b) => (a.fields['Order'] ?? 1e9) - (b.fields['Order'] ?? 1e9))
    .map((q, i) => {
      const label = `Screener question ${q.fields['Order'] ?? i + 1}`;
      const text = str(q.fields['Question']).trim();
      const type = TYPES[str(q.fields['Answer type'])] || 'one';
      const options = type === 'text' ? [] : str(q.fields['Options']).split(/\r?\n/).map(o => o.trim()).filter(Boolean);
      const screenOut = str(q.fields['Screen out']).split(/\r?\n/).map(o => o.trim()).filter(Boolean);
      const sectionName = str(q.fields['Section']);
      if (sectionName && !SECTIONS[sectionName]) problems.push(`${label}: Section "${sectionName}" isn't one of Qualifying, About you, After the tasks.`);
      const section = SECTIONS[sectionName] || (screenOut.length ? 'qualify' : 'about');
      if (!text) problems.push(`${label} has no wording.`);
      if (type !== 'text' && options.length < 2) problems.push(`${label} needs at least two options (one per line).`);
      if (type === 'text' && section === 'qualify') problems.push(`${label} is a Short answer, which can't qualify anyone. Make it Pick one or Pick any, or move it to About you or After the tasks.`);
      if (screenOut.length && section !== 'qualify') problems.push(`${label} has Screen out answers but its Section is "${sectionName}". Only Qualifying questions can screen people out.`);
      screenOut.forEach(o => { if (!options.includes(o)) problems.push(`${label}: screen-out answer "${o}" doesn't match any option exactly.`); });
      if (screenOut.length && screenOut.length === options.length) problems.push(`${label} screens out every answer.`);
      return { id: q.id, text, type, section, options, screenOut };
    });
  const sectionOrder = { qualify: 0, about: 1, after: 2 };
  screener.sort((a, b) => sectionOrder[a.section] - sectionOrder[b.section]); // stable: keeps Order within a section

  const adminCode = test.id.replace(/^rec/, '');
  const out = {
    slug,
    title: str(f['Participant title']).trim() || str(f['Name']).trim(),
    intro: str(f['Intro']).trim(),
    thankYou: str(f['Thank-you message']).trim(),
    screenOutMessage: str(f['Screen-out message']).trim(),
    closed: str(f['Status']) === 'Closed',
    tree,
    screener,
    tasks: tasks.map(t => ({ id: t.id, text: str(t.fields['Task']).trim() })),
    repeatProtection,
    adminHash: await sha256(`${slug}:admin:${adminCode}`)
  };
  // Each participant gets tasks 2..N in their own random order; task 1 stays first as a warm-up.
  if (f['Shuffle task order'] && tasks.length > 2) out.shuffleTasks = true;
  const legacy = str(f['Earlier study title']).trim();
  if (legacy) out.legacyStudyTitle = legacy;
  // Never published. The hosted Worker keeps this server-side to score sessions and link
  // them to their test and invite records, the job the Airtable automation does today.
  const answerKey = {};
  tasks.forEach(t => {
    answerKey[t.id] = str(t.fields['Correct answers']).split(/\r?\n/).map(l => norm(l)).filter(Boolean)
      .map(parts => (parts[0] === tree.label.toLowerCase() ? parts.slice(1) : parts).join(' > '));
  });
  const inviteRecords = {};
  allInvites.filter(inv => links(inv.fields['Test']).includes(test.id)).forEach(inv => { inviteRecords[inv.id.replace(/^rec/, '')] = inv.id; });
  const secret = { testRecordId: test.id, rootLabel: tree.label, answerKey, inviteRecords };
  return { slug, name: str(f['Name']), out, secret, problems };
}

// Every Live/Closed test, built and checked. Returns { built, bad }; publish nothing when bad has any.
export async function buildAll({ tests = [], tasks = [], invites = [], screener = [] }, sha256) {
  const publish = tests.filter(t => ['Live', 'Closed'].includes(str(t.fields['Status'])));
  const built = await Promise.all(publish.map(t => buildTest(t, tasks, invites, screener, sha256)));
  const slugs = built.map(b => b.slug);
  slugs.filter((s, i) => slugs.indexOf(s) !== i).forEach(s => {
    built.filter(b => b.slug === s).forEach(b => b.problems.push(`Another Live/Closed test also uses the slug "${s}".`));
  });
  return { built, bad: built.filter(b => b.problems.length) };
}

export function problemsText(bad) {
  return bad.map(b => `${b.name || '(unnamed test)'} [${b.slug}]\n` + b.problems.map(p => '  - ' + p).join('\n')).join('\n');
}
