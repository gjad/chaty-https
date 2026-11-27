import { Hono } from 'hono';
import { resolveAgent, verifiedVisitorIds } from '../lib/auth';
import type { AppEnv } from '../lib/auth';
import { RATE_LIMITER_DOWN, getHub, rateLimitStrict } from '../lib/access';
import { UPLOAD_KEY_PATTERN, clientKey } from '../lib/util';

const files = new Hono<AppEnv>();

// Reads per client address per minute (a chat page loads many thumbnails; this only stops scraping).
const READ_LIMIT_PER_MINUTE = 600;

// Access-controlled image delivery: the room's visitor or any agent. Credentials come from the x-visitor-token
// header, the signed visitor cookie or a live agent session - never from the URL.
files.get('/*', async (c) => {
  const prefix = '/chatuploads/';
  let key = '';
  try {
    key = decodeURIComponent(new URL(c.req.url).pathname.slice(prefix.length)).trim();
  } catch {
    return c.json({ error: 'Invalid filename' }, 400);
  }

  if (!key || key.includes('..') || key.includes('\\') || key.startsWith('/') || !UPLOAD_KEY_PATTERN.test(key)) {
    return c.json({ error: 'Invalid filename' }, 400);
  }

  // Fail closed: if the limiter is down, nothing is served.
  const retry = await rateLimitStrict(c.env, 'file-read', clientKey(c.req.raw), READ_LIMIT_PER_MINUTE, 60_000);
  if (retry === RATE_LIMITER_DOWN) return c.json({ error: 'Service temporarily unavailable' }, 503);
  if (retry !== null) {
    c.header('Retry-After', String(retry));
    return c.json({ error: 'Too many requests' }, 429);
  }

  const access = await getHub(c.env).getFileAccess({
    key,
    agent: !!(await resolveAgent(c)),
    visitorIds: await verifiedVisitorIds(c)
  });
  if (access === 'not-found') return c.json({ error: 'File not found' }, 404);
  if (access === 'forbidden') return c.json({ error: 'Forbidden' }, 403);

  const object = await c.env.UPLOADS.get(key);
  if (!object) return c.json({ error: 'File not found' }, 404);

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('ETag', object.httpEtag);
  // Authorized content must not be stored by shared caches or reused for another credential.
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  // If the object is ever opened as a document, it can neither run script nor load anything.
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox");

  if (c.req.header('if-none-match') === object.httpEtag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(object.body, { headers });
});

export default files;
