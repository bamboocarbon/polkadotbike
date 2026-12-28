// Gatekeeper for the climb pages' Google Photo view. Google gives 1,000 free 3D Tiles loads a month and charges
// after that, so the browser only gets the API key from here, and only while this month's count is under the cap.
// Past the cap (or with no key / no Redis) the button is hidden and the page stays on our own 3D View.
//
// GET  /api/photo -> { available }          (costs nothing; decides whether to show the button)
// POST /api/photo -> { key } | 429/503      (claims one load)
//
// Needs the Worker Secret GOOGLE_TILES_KEY. Uses the pageview counter's Upstash Redis, namespace pdb:photo.
// Fails closed, unlike the counters: an error must never lead to an uncounted, billable load.
import { ALLOWED_ORIGINS, BOT_UA, redis } from './pageviews.js';

export const MONTHLY_CAP = 950; // margin under Google's 1,000
const PER_IP_DAILY = 20; // stops one visitor using up the month
const NS = 'pdb:photo';

// Google's billing month runs on US Pacific time.
const billingDay = (now) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(now);

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export async function handlePhoto(request, env, now = new Date()) {
  const ready = env.GOOGLE_TILES_KEY && env.KV_REST_API_URL && env.KV_REST_API_TOKEN;
  const day = billingDay(now);
  const monthKey = `${NS}:month:${day.slice(0, 7)}`;
  try {
    if (request.method === 'GET') {
      if (!ready) return json({ available: false });
      const [{ result }] = await redis(env, [['GET', monthKey]]);
      return json({ available: Number(result ?? 0) < MONTHLY_CAP });
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
    const ua = request.headers.get('user-agent') || '';
    if (!ALLOWED_ORIGINS.has(request.headers.get('origin') || '') || !ua || BOT_UA.test(ua)) return json({}, 403);
    if (!ready) return json({}, 503);

    const ipKey = `${NS}:ip:${day}:${request.headers.get('cf-connecting-ip') || 'unknown'}`;
    const [{ result: mine }] = await redis(env, [['INCR', ipKey], ['EXPIRE', ipKey, 60 * 60 * 24]]);
    if (Number(mine) > PER_IP_DAILY) return json({}, 429);
    const [{ result: used }] = await redis(env, [['INCR', monthKey], ['EXPIRE', monthKey, 60 * 60 * 24 * 70]]);
    if (Number(used) > MONTHLY_CAP) return json({}, 429);
    return json({ key: env.GOOGLE_TILES_KEY });
  } catch {
    return request.method === 'GET' ? json({ available: false }) : json({}, 503);
  }
}
