// Regression checks for the credential / image-delivery hardening (same-origin agent cookies, URL tokens,
// image read protection, upload limits). Runs against a local `wrangler dev` started in STRICT mode, i.e. WITHOUT
// ALLOW_ANY_ORIGIN (the default wrangler.jsonc ALLOWED_ORIGINS already contains https://*.efxopen.com):
//   1. npx wrangler dev --local                      (separate terminal)
//   2. npm run agent:create -- alice secret123 Alice (needs ADMIN_TOKEN in .dev.vars)
//   3. node scripts/regression.mjs
// The final "limits" section exhausts the per-IP read limit (600/min) and a visitor's upload limit (20 / 15 min).
// Rate-limit state is persisted by wrangler dev, so wait a minute (reads) / 15 minutes (uploads) before re-running,
// or delete .wrangler/state.
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const WS_BASE = BASE.replace(/^http/, 'ws');
const USER = process.env.AGENT_USER || 'alice';
const PASS = process.env.AGENT_PASS || 'secret123';
const SIBLING = 'https://x.efxopen.com'; // allowed to embed the widget, same site as the agent app
const EVIL = 'https://evil.example.org'; // not allowed at all

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ok   ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}`, extra === undefined ? '' : JSON.stringify(extra));
  }
};

const call = async (path, init = {}) => {
  const res = await fetch(`${BASE}${path}`, init);
  let body = null;
  try {
    body = await res.clone().json();
  } catch {
    /* not json */
  }
  return { res, body };
};

const cookieJar = (res) => {
  const jar = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const idx = pair.indexOf('=');
    jar[pair.slice(0, idx)] = decodeURIComponent(pair.slice(idx + 1));
  }
  return jar;
};

const PNG = Uint8Array.from(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
);

const pngForm = (roomId = '') => {
  const fd = new FormData();
  fd.append('image', new File([PNG], 'dot.png', { type: 'image/png' }));
  fd.append('roomId', roomId);
  return fd;
};

// Opens a socket, sends agent-login with `frame` and reports whether the agent was accepted (room-list arrives).
const wsAgentLogin = (headers, frame) =>
  new Promise((resolve) => {
    const ws = new WebSocket(`${WS_BASE}/ws`, { headers });
    let accepted = false;
    const done = (value) => {
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* closed */
      }
      resolve(value);
    };
    const timer = setTimeout(() => done(accepted), 2000);
    ws.onopen = () => ws.send(JSON.stringify({ e: 'agent-login', d: frame }));
    ws.onmessage = (evt) => {
      try {
        if (JSON.parse(evt.data).e === 'room-list') {
          accepted = true;
          done(true);
        }
      } catch {
        /* ignore */
      }
    };
    ws.onerror = () => done(false);
  });

// ------------------------------------------------------------------ setup
console.log('setup');
const login = await call('/api/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: USER, password: PASS })
});
check('agent login (no Origin)', login.res.status === 200, login.body);
const jar = cookieJar(login.res);
const agentToken = jar.agent_token;
const agentSession = login.body?.sessionId;
const agentCookie = `agent_token=${agentToken}; agent_session=${agentSession}`;

const newVisitor = async () => {
  const { res, body } = await call('/api/visitor-auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: SIBLING },
    body: '{}'
  });
  return { id: body.visitorId, token: body.visitorToken, cookie: `visitorAuth=${encodeURIComponent(cookieJar(res).visitorAuth)}` };
};

const visitor = await newVisitor();
const other = await newVisitor();
check('visitors created', !!visitor.token && !!other.token);

const up = await call('/api/upload', { method: 'POST', headers: { origin: SIBLING, 'x-visitor-token': visitor.token }, body: pngForm() });
check('visitor upload from sibling origin', up.res.status === 200 && !!up.body?.url, up.body);
const fileUrl = up.body.url;
const roomId = up.body.roomId;

// ------------------------------------------------------------------ 1. agent cookies only for our own origin
console.log('1. agent cookie only same-origin / Origin-less');
{
  const verify = (headers) => call('/api/verify-token', { headers });
  check('cookie, no Origin -> 200', (await verify({ cookie: agentCookie })).res.status === 200);
  check('cookie, own Origin -> 200', (await verify({ cookie: agentCookie, origin: BASE })).res.status === 200);
  check('cookie, sibling Origin -> 401', (await verify({ cookie: agentCookie, origin: SIBLING })).res.status === 401);
  check('cookie, evil Origin -> 401', (await verify({ cookie: agentCookie, origin: EVIL })).res.status === 401);
  check(
    'explicit Bearer + x-session-id, sibling Origin -> 200',
    (await verify({ authorization: `Bearer ${agentToken}`, 'x-session-id': agentSession, origin: SIBLING })).res.status === 200
  );

  const hist = (headers) => call(`/api/history/${roomId}`, { headers });
  check('history: cookie, no Origin -> 200', (await hist({ cookie: agentCookie })).res.status === 200);
  check('history: cookie, sibling Origin -> 401', (await hist({ cookie: agentCookie, origin: SIBLING })).res.status === 401);

  const upAgent = await call('/api/upload', { method: 'POST', headers: { cookie: agentCookie, origin: SIBLING }, body: pngForm(roomId) });
  check('upload: agent cookie, sibling Origin -> 401', upAgent.res.status === 401, upAgent.body);

  const kb = await call('/api/knowledge-base', { headers: { cookie: agentCookie, origin: SIBLING } });
  check('knowledge-base: agent cookie, sibling Origin -> 401', kb.res.status === 401, kb.body);

  const al = await call('/api/audit-log', { headers: { cookie: agentCookie, origin: SIBLING } });
  check('audit-log: agent cookie, sibling Origin -> 401', al.res.status === 401, al.body);

  check('ws: cookie, own Origin, agent-login -> accepted', await wsAgentLogin({ origin: BASE, cookie: agentCookie }, {}));
  check('ws: cookie, sibling Origin, agent-login -> NOT accepted', !(await wsAgentLogin({ origin: SIBLING, cookie: agentCookie }, {})));
  check(
    'ws: sibling Origin, explicit token in frame -> accepted',
    await wsAgentLogin({ origin: SIBLING }, { token: agentToken, sessionId: agentSession })
  );
}

// ------------------------------------------------------------------ 2/3. no URL tokens
console.log('2/3. visitor token only from header');
{
  const get = (path, headers = {}) => call(path, { headers });
  check('history: header token -> 200', (await get(`/api/history/${roomId}`, { 'x-visitor-token': visitor.token, origin: SIBLING })).res.status === 200);
  check('history: ?vt= only -> 401', (await get(`/api/history/${roomId}?vt=${encodeURIComponent(visitor.token)}`, { origin: SIBLING })).res.status === 401);
  check(
    'history: ?vt= ignored, valid header still authorizes',
    (await get(`/api/history/${roomId}?vt=garbage`, { 'x-visitor-token': visitor.token, origin: SIBLING })).res.status === 200
  );

  const img = (headers) => fetch(`${BASE}${fileUrl}`, { headers });
  check('image: header token -> 200', (await img({ 'x-visitor-token': visitor.token, origin: SIBLING })).status === 200);
  check('image: signed visitor cookie -> 200', (await img({ cookie: visitor.cookie })).status === 200);
  check('image: agent cookie, no Origin -> 200', (await img({ cookie: agentCookie })).status === 200);
  check('image: agent cookie, sibling Origin -> 403', (await img({ cookie: agentCookie, origin: SIBLING })).status === 403);
  const viaUrl = await fetch(`${BASE}${fileUrl}?vt=${encodeURIComponent(visitor.token)}`, { headers: { origin: SIBLING } });
  check('image: ?vt= only -> 403', viaUrl.status === 403);

  const auth = await call(`/api/visitor-auth?vt=${encodeURIComponent(visitor.token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: SIBLING },
    body: '{}'
  });
  check('visitor-auth: ?vt= does not continue an identity', auth.body?.visitorId && auth.body.visitorId !== visitor.id, auth.body);
}

// ------------------------------------------------------------------ 4. image delivery
console.log('4. image delivery');
{
  const res = await fetch(`${BASE}${fileUrl}`, { headers: { 'x-visitor-token': visitor.token, origin: SIBLING } });
  check('Cache-Control private, no-store', /no-store/.test(res.headers.get('cache-control') || '') && /private/.test(res.headers.get('cache-control') || ''), res.headers.get('cache-control'));
  check('X-Content-Type-Options nosniff', res.headers.get('x-content-type-options') === 'nosniff');
  check('Referrer-Policy no-referrer', res.headers.get('referrer-policy') === 'no-referrer');
  check('sandbox CSP', /sandbox/.test(res.headers.get('content-security-policy') || '') && /default-src 'none'/.test(res.headers.get('content-security-policy') || ''));
  check('CORS grants sibling origin', res.headers.get('access-control-allow-origin') === SIBLING, res.headers.get('access-control-allow-origin'));
  check('content-type image/png', res.headers.get('content-type') === 'image/png');

  const etag = res.headers.get('etag');
  const cond = await fetch(`${BASE}${fileUrl}`, { headers: { 'x-visitor-token': visitor.token, 'if-none-match': etag } });
  check('conditional request -> 304', cond.status === 304);
  const condAnon = await fetch(`${BASE}${fileUrl}`, { headers: { 'if-none-match': etag } });
  check('conditional request without credentials -> 403 (no 304 leak)', condAnon.status === 403);

  const pre = await fetch(`${BASE}${fileUrl}`, {
    method: 'OPTIONS',
    headers: { origin: SIBLING, 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-visitor-token' }
  });
  check('CORS preflight allows x-visitor-token', /x-visitor-token/i.test(pre.headers.get('access-control-allow-headers') || ''), pre.headers.get('access-control-allow-headers'));

  check('another visitor cannot read the file -> 403', (await fetch(`${BASE}${fileUrl}`, { headers: { 'x-visitor-token': other.token } })).status === 403);
  check('unregistered object -> 404', (await fetch(`${BASE}/chatuploads/2020/01/00000000-nope.png`, { headers: { 'x-visitor-token': visitor.token } })).status === 404);
  check('traversal rejected', [400, 404].includes((await fetch(`${BASE}/chatuploads/..%2F..%2Fx.png`, { headers: { 'x-visitor-token': visitor.token } })).status));
}

console.log('4. upload guards');
{
  const big = new FormData();
  big.append('image', new File([new Uint8Array(5 * 1024 * 1024 + 200 * 1024)], 'big.png', { type: 'image/png' }));
  big.append('roomId', roomId);
  const tooBig = await call('/api/upload', { method: 'POST', headers: { origin: SIBLING, 'x-visitor-token': visitor.token }, body: big });
  check('oversized body -> 413', tooBig.res.status === 413, tooBig.body);

  const notForm = await call('/api/upload', {
    method: 'POST',
    headers: { origin: SIBLING, 'x-visitor-token': visitor.token, 'content-type': 'application/json' },
    body: '{"a":1}'
  });
  check('non-multipart body -> 400', notForm.res.status === 400, notForm.body);

  const fake = new FormData();
  fake.append('image', new File([new TextEncoder().encode('<script>1</script>')], 'x.png', { type: 'image/png' }));
  const notImage = await call('/api/upload', { method: 'POST', headers: { origin: SIBLING, 'x-visitor-token': visitor.token }, body: fake });
  check('non-image content -> 400', notImage.res.status === 400, notImage.body);

  const foreignRoom = await call('/api/upload', { method: 'POST', headers: { origin: SIBLING, 'x-visitor-token': other.token }, body: pngForm(roomId) });
  check('visitor cannot upload into another visitor room -> 403', foreignRoom.res.status === 403, foreignRoom.body);
}

// ------------------------------------------------------------------ limits (exhausts quotas, keep last)
console.log('limits');
{
  const burner = await newVisitor();
  let limited = null;
  let attempts = 0;
  for (; attempts < 30 && !limited; attempts += 1) {
    const r = await call('/api/upload', { method: 'POST', headers: { origin: SIBLING, 'x-visitor-token': burner.token }, body: new FormData() });
    if (r.res.status === 429) limited = r;
  }
  check('upload: visitor limited (429 + Retry-After) within 30 attempts', !!limited && !!limited.res.headers.get('retry-after'), { attempts });
  check('upload: limit reached after ~20 attempts', attempts >= 18 && attempts <= 22, { attempts });

  let readLimited = null;
  let reads = 0;
  for (; reads < 700 && !readLimited; reads += 1) {
    const r = await fetch(`${BASE}/chatuploads/2020/01/missing-${reads}.png`);
    if (r.status === 429) readLimited = r;
  }
  check('image read: 429 + Retry-After after the per-minute budget', !!readLimited && !!readLimited.headers.get('retry-after'), { reads });
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
