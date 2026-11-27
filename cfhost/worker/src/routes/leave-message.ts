import { Hono } from 'hono';
import type { AppEnv } from '../lib/auth';
import { getHub, rateBlocked, rateFail } from '../lib/access';
import { clientKey, readJsonBody, sanitizePageUrl } from '../lib/util';
import { recordAudit } from '../lib/audit';
import { securityLog } from '../lib/log';
import { tokensMatch } from '../lib/token';

// Leave-a-message fallback for when the live chat (WebSocket) is unreachable. Called server-to-server by the
// website's Pages Function, never by browsers:
//   POST /api/leave-message   Authorization: Bearer <LEAVE_MESSAGE_TOKEN>
//   {name?, email?, phone?, message?, page?, ip?}   (all optional, nothing is screened)
// It opens a new room that contains the message, so it shows up in the agent app like a visitor message.
// Disabled (404) unless the LEAVE_MESSAGE_TOKEN secret is set.
const leaveMessage = new Hono<AppEnv>();

const MAX_BODY_BYTES = 16 * 1024;
const FAIL_WINDOW_MS = 15 * 60 * 1000;

// Drops control characters (keeps \n and \t), trims and clips.
const clean = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max) : '';

leaveMessage.post('/', async (c) => {
  const expected = c.env.LEAVE_MESSAGE_TOKEN;
  if (!expected) return c.json({ error: 'Not found' }, 404);

  const ip = clientKey(c.req.raw);
  const blocked = await rateBlocked(c.env, 'leave-fail', ip, 10, FAIL_WINDOW_MS);
  if (blocked !== null) {
    securityLog('leave_message_rate_limited', c.req.raw);
    c.header('Retry-After', String(blocked));
    return c.json({ error: 'Too many failed attempts' }, 429);
  }

  const provided = (c.req.header('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!provided || !(await tokensMatch(provided, expected))) {
    securityLog('leave_message_unauthorized', c.req.raw);
    await rateFail(c.env, 'leave-fail', ip, 10, FAIL_WINDOW_MS);
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const parsed = await readJsonBody(c.req.raw, MAX_BODY_BYTES);
  if (!parsed.ok) return c.json({ error: 'Invalid request' }, parsed.status);
  const body = parsed.body;

  const name = clean(body.name, 80);
  const email = clean(body.email, 200);
  const phone = clean(body.phone, 40);
  const message = clean(body.message, 2000);
  const page = sanitizePageUrl(body.page);
  const endUserIp = clean(body.ip, 64);

  // No content screening: whatever the website forwards is accepted. Filtering is the Pages Function's job.
  const result = await getHub(c.env).submitLeaveMessage({ name, email, phone, message, page, ip: endUserIp });
  recordAudit(c, {
    actorType: 'visitor',
    actorId: 'leave-message',
    action: 'leave_message',
    result: result.ok ? 'ok' : 'fail',
    target: result.ok ? result.roomId : null,
    detail: `ip=${endUserIp || '-'}`
  });
  if (!result.ok) return c.json({ error: 'Failed to store message' }, 500);
  return c.json({ success: true, roomId: result.roomId });
});

export default leaveMessage;
