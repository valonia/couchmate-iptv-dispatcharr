// Recordings, through Dispatcharr's DVR: Dispatcharr records the channel (its own stream, so nobody has to be
// watching) to an MKV file; this plugin books, lists, plays and removes them through Dispatcharr's API, with an
// API key from Dispatcharr (its user settings → API key).
//
// A recording is { id, channel, start, end, status, title, description, programStart, programEnd } with times in
// seconds. status: 'scheduled' | 'recording' | 'completed' | 'failed'.

import { Readable } from 'node:stream';

const STATUS = { scheduled: 'scheduled', recording: 'recording', completed: 'completed' };

export function createDvr({ base, key }) {
  const enabled = Boolean(base && key);
  const headers = (extra = {}) => ({ 'X-API-Key': key, ...extra });

  async function call(method, p, body) {
    const r = await fetch(`${base}/api/channels/recordings/${p}`, {
      method,
      headers: headers(body ? { 'content-type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await r.text();
    if (r.status === 401 || r.status === 403) throw new Error('Dispatcharr did not accept the API key (the IPTV plugin settings)');
    if (!r.ok) throw new Error(`Dispatcharr answered ${r.status}: ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch { return null; }
  }

  const sec = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? Math.round(t / 1000) : null; };
  function shape(x) {
    const cp = x.custom_properties || {};
    const prog = cp.program || {};
    const start = sec(x.start_time), end = sec(x.end_time);
    const now = Date.now() / 1000;
    let status = STATUS[cp.status];
    if (!status) status = cp.status ? 'failed' : start > now ? 'scheduled' : end > now ? 'recording' : 'failed';
    // Recorded, but the file is gone (removed in Dispatcharr, or the remux failed).
    if (status === 'completed' && !cp.file_path) status = 'failed';
    return {
      id: String(x.id),
      channel: String(x.channel),
      start, end, status,
      title: String(prog.title || '').slice(0, 200) || null,
      description: String(prog.description || '').slice(0, 1000) || null,
      programStart: sec(prog.start_time) ?? start,
      programEnd: sec(prog.end_time) ?? end,
    };
  }

  let cache = { at: 0, list: null, pending: null };
  /** Every recording, newest first (kept for 20 s – the guide asks often). */
  async function list({ fresh = false } = {}) {
    if (!enabled) return [];
    if (!fresh && cache.list && Date.now() - cache.at < 20000) return cache.list;
    if (cache.pending) return cache.pending;
    cache.pending = (async () => {
      try {
        const d = await call('GET', '');
        const l = (Array.isArray(d) ? d : d?.results || []).map(shape).sort((a, b) => b.start - a.start);
        cache = { at: Date.now(), list: l, pending: null };
        return l;
      } finally { cache.pending = null; }
    })();
    return cache.pending;
  }
  const forget = () => { cache = { at: 0, list: null, pending: null }; };

  /** The recording of this programme on this channel, if there is one. */
  const findFor = (recs, channel, p) => recs.find((r) => r.channel === String(channel) && r.status !== 'failed'
    && (r.programStart === p.start || (r.start <= p.start + 60 && r.end >= p.end - 60)));

  /** Books a programme: from `before` minutes ahead of its start (or now) to `after` minutes past its end. */
  async function book(channel, p, { before = 2, after = 5 } = {}) {
    const now = Date.now() / 1000;
    const start = Math.max(p.start - before * 60, now + 5);
    const end = p.end + after * 60;
    if (end <= now + 30) throw new Error('That programme is over');
    const iso = (s) => new Date(s * 1000).toISOString();
    await call('POST', '', {
      channel: Number(channel),
      start_time: iso(start),
      end_time: iso(end),
      custom_properties: {
        program: { title: p.title, description: p.description || '', start_time: iso(p.start), end_time: iso(p.end) },
        source: 'couchmate',
      },
    });
    forget();
  }

  async function remove(id) {
    await call('DELETE', `${encodeURIComponent(id)}/`);
    forget();
  }

  /** Passes a finished recording's file on to an app, with seeking (Range). */
  async function stream(req, res, id) {
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const h = headers();
    if (req.headers.range) h.range = req.headers.range;
    let up;
    try {
      up = await fetch(`${base}/api/channels/recordings/${encodeURIComponent(id)}/file/`, { headers: h, signal: ac.signal, redirect: 'manual' });
    } catch {
      if (!res.headersSent && !ac.signal.aborted) { res.writeHead(502); res.end(); }
      return;
    }
    // A redirect means the recording is still running (Dispatcharr then points at its live HLS).
    if (up.status >= 300 && up.status < 400) { res.writeHead(409, { 'content-type': 'text/plain' }); return res.end('Still recording'); }
    const out = {};
    for (const n of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      const v = up.headers.get(n);
      if (v) out[n] = v;
    }
    res.writeHead(up.status, out);
    if (!up.body || req.method === 'HEAD') return res.end();
    Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
  }

  return { enabled, list, findFor, book, remove, stream, forget };
}
