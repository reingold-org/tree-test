// Builds the dispatch Worker's deploy config for the GitHub workflow (.github/workflows/deploy-hosting.yml).
//
// The real config (account ID, KV ID, Access audience, hostnames) never goes in this public repo.
// It lives in the repo secret DISPATCH_WRANGLER_CONFIG: the contents of the wrangler.jsonc that
// was used to deploy by hand. This script reads it, makes sure automatic client updates are on,
// checks nothing is left as REPLACE_ME, and writes dispatch/wrangler.ci.json (git-ignored).
//
//   DISPATCH_WRANGLER_CONFIG='{...}' node scripts/ci-config.mjs

import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// JSONC -> JSON: drops // and /* */ comments and trailing commas, leaving strings alone
// (route patterns like "*.example.dev/*" contain comment-like text).
export function parseJsonc(text) {
  let out = '', i = 0, inStr = false;
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') { out += n || ''; i += 2; continue; }
      if (c === '"') inStr = false;
      i++; continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i = text.indexOf('*/', i + 2); i = i === -1 ? text.length : i + 2; continue; }
    out += c; i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export function buildCiConfig(text) {
  if (!String(text || '').trim()) throw new Error('The DISPATCH_WRANGLER_CONFIG secret is empty.');
  let cfg;
  try { cfg = parseJsonc(text); } catch (e) { throw new Error('DISPATCH_WRANGLER_CONFIG isn’t valid JSON/JSONC: ' + e.message); }
  const missing = ['name', 'main', 'dispatch_namespaces', 'kv_namespaces', 'vars'].filter(k => !cfg[k]);
  if (missing.length) throw new Error('DISPATCH_WRANGLER_CONFIG is missing: ' + missing.join(', '));
  const left = JSON.stringify(cfg).match(/REPLACE_ME[A-Z_]*/g);
  if (left) throw new Error('DISPATCH_WRANGLER_CONFIG still has placeholders: ' + [...new Set(left)].join(', '));
  // Merges should reach clients without anyone pressing "Update clients".
  cfg.vars.AUTO_UPDATE_CLIENTS = cfg.vars.AUTO_UPDATE_CLIENTS || 'true';
  cfg.triggers = cfg.triggers || {};
  if (!(cfg.triggers.crons || []).length) cfg.triggers.crons = ['*/5 * * * *'];
  return cfg;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const cfg = buildCiConfig(process.env.DISPATCH_WRANGLER_CONFIG);
    const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'dispatch', 'wrangler.ci.json');
    writeFileSync(out, JSON.stringify(cfg, null, 2));
    console.log(`Deploy config ready for ${cfg.name} (auto-update ${cfg.vars.AUTO_UPDATE_CLIENTS}, cron ${cfg.triggers.crons.join(' ')}).`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
