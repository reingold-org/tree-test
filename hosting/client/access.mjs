// Cloudflare Access sign-in check, shared by the client Worker and the dispatch Worker.
//
// Access sits in front of the protected paths and adds a signed JWT to every request it lets
// through (Cf-Access-Jwt-Assertion). We check that token here as well, so a request that
// reaches the Worker some other way (a mistyped Access path, a workers.dev URL) is refused.
//
// env.ACCESS_TEAM_DOMAIN  e.g. "reingold.cloudflareaccess.com"
// env.ACCESS_AUD          the Access application's audience tag
// env.ALLOW_NO_ACCESS     "true" only for local development: skips the check

const JWKS_TTL_MS = 10 * 60 * 1000;
const jwksCache = new Map(); // team domain -> { at, keys }

function b64urlBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64urlJson = s => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

async function jwks(team, fetcher) {
  const hit = jwksCache.get(team);
  if (hit && Date.now() - hit.at < JWKS_TTL_MS) return hit.keys;
  const r = await fetcher(`https://${team}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error('Could not load Access signing keys: HTTP ' + r.status);
  const { keys = [] } = await r.json();
  jwksCache.set(team, { at: Date.now(), keys });
  return keys;
}

// Resolves to { email, sub } or null.
export async function verifyAccessJwt(token, { team, aud, fetcher = fetch, now = Date.now() }) {
  if (!token || !team || !aud) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try { header = b64urlJson(parts[0]); payload = b64urlJson(parts[1]); } catch { return null; }
  if (header.alg !== 'RS256') return null;
  const jwk = (await jwks(team, fetcher)).find(k => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) return null;
  if (payload.iss && payload.iss !== `https://${team}`) return null;
  const secs = now / 1000;
  if (typeof payload.exp !== 'number' || payload.exp < secs) return null;
  if (typeof payload.nbf === 'number' && payload.nbf > secs + 60) return null;
  return { email: payload.email || '', sub: payload.sub || '' };
}

// Resolves to the signed-in identity, or null when the request isn't signed in.
export async function accessIdentity(request, env, fetcher) {
  if (env.ALLOW_NO_ACCESS === 'true') return { email: 'local-dev', sub: 'local-dev' };
  const token = request.headers.get('cf-access-jwt-assertion') || '';
  return verifyAccessJwt(token, { team: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD, fetcher });
}
