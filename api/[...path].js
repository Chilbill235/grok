// Vercel edge for the command center.
//
// Vercel cannot run the trading floor itself: serverless functions live for
// seconds, cannot hold a WebSocket to Pump.fun, and cannot keep a signing key
// in memory. So this function is a thin, read-only proxy to the floor running
// on your own machine (exposed with a tunnel such as Cloudflare Tunnel).
//
// Environment variables (set in the Vercel project):
//   BOT_API_URL                https://your-tunnel-host  (required)
//   BOT_API_TOKEN              same value as in the floor's .env (optional)
//   BOT_ALLOW_REMOTE_COMMANDS  "true" to allow ARM / KILL / BUY / SELL over REST
const TARGET = (process.env.BOT_API_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.BOT_API_TOKEN || '';
const ALLOW_COMMANDS = process.env.BOT_ALLOW_REMOTE_COMMANDS === 'true';
const TIMEOUT_MS = 15_000;

export default async function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  if (!TARGET) {
    res.status(503).json({
      ok: false,
      error: 'BOT_API_URL is not set. Add the public URL of your trading PC, then redeploy.',
    });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !ALLOW_COMMANDS) {
    res.status(403).json({
      ok: false,
      error: 'Remote commands are off. Set BOT_ALLOW_REMOTE_COMMANDS=true in Vercel to allow them.',
    });
    return;
  }

  const raw = req.query.path;
  const path = Array.isArray(raw) ? raw.join('/') : String(raw || '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const headers = { accept: 'application/json' };
    if (TOKEN) headers['x-bot-token'] = TOKEN;
    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      headers['content-type'] = 'application/json';
      body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    }
    const upstream = await fetch(`${TARGET}/api/${path}`, {
      method: req.method,
      headers,
      body,
      signal: controller.signal,
    });
    const text = await upstream.text();
    res.status(upstream.status);
    res.setHeader('content-type', upstream.headers.get('content-type') || 'application/json');
    res.send(text);
  } catch (err) {
    res.status(502).json({ ok: false, error: `Trading PC unreachable: ${err.message}` });
  } finally {
    clearTimeout(timer);
  }
}
