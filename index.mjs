// IPTV plugin for Couchmate: live TV, movies and series from Dispatcharr over the Xtream API.
//
// - Three menu entries: Live TV (channels with a programme guide), Movies and Series.
// - Search finds channels, movies and series.
// - Streams go through this plugin (proxy mode), so the apps never see the Xtream login.
//   Movies and episodes are downloaded once and shared by every viewer (sharedvod.mjs).
// - The next episode starts automatically, and favourite series report new episodes.
// - A merged programme guide for Dispatcharr: the provider's guide first, fallback sources fill the gaps.
// - Channels Dispatcharr has no guide for are found by name in the provider's guide (nameguide.mjs).
// - Recordings through Dispatcharr's DVR (dvr.mjs): hold OK on a programme in the guide; a Recordings menu.
//
// Item ids: "live:<stream id>", "movie:<stream id>:<ext>", "series:<series id>",
//           "episode:<episode id>:<ext>:<series id>", "rec:<recording id>".

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { SharedVod } from './sharedvod.mjs';
import { buildMergedEpg } from './epgmerge.mjs';
import { loadNameGuide, nameGuideFrom, guideKey } from './nameguide.mjs';
import { liveView, postersView, seriesView, filmView, liveOverlay, noticeView, recordingsView, recordingView } from './views.mjs';
import { createDvr } from './dvr.mjs';

const ICONS = {
  live: 'M21 6h-7.59l3.29-3.29L16 2l-4 4-4-4-.71.71L10.59 6H3c-1.1 0-2 .89-2 2v12c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V8c0-1.11-.9-2-2-2zm0 14H3V8h18v12zM9 10v8l7-4z',
  movies: 'M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z',
  series: 'M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-8 12.5v-9l6 4.5-6 4.5z',
  recordings: 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm0-13a5 5 0 1 0 0 10 5 5 0 0 0 0-10z',
};
const KINDS = {
  live: { cats: 'get_live_categories', items: 'get_live_streams' },
  movies: { cats: 'get_vod_categories', items: 'get_vod_streams' },
  series: { cats: 'get_series_categories', items: 'get_series' },
};
const SEARCH_TTL = 30 * 60 * 1000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const EXT = /^[A-Za-z0-9]{1,8}$/;

const str = (v) => (v === null || v === undefined ? '' : String(v));
const clean = (v, max) => str(v).replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const asArray = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
const pad2 = (n) => String(n).padStart(2, '0');
const trimSlash = (s) => str(s).trim().replace(/\/+$/, '');
/** Xtream sends guide titles base64-encoded. */
const b64 = (v) => {
  const s = str(v);
  if (!s || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return s;
  const d = Buffer.from(s, 'base64').toString('utf8');
  return d.includes('�') ? s : d;
};
const fold = (s) => str(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// Tags like [4K], (2018), |SE| do not count when matching.
/** Removes typical IPTV tags from titles: "Film [PRE] (2018)" → "Film". */
const cleanTitle = (name) => str(name).replace(/\s*[\[(][^\])]*[\])]/g, '').replace(/\s{2,}/g, ' ').trim() || str(name);
const searchable = (name) => fold(name).replace(/[\[(|][^\])|]*[\])|]/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

export default function setup(api) {
  const s = api.settings;
  const cfg = {
    url: trimSlash(s.xtreamUrl),
    user: str(s.user),
    pass: str(s.pass),
    mode: s.streamMode === 'direct' ? 'direct' : 'proxy',
    publicUrl: trimSlash(s.publicXtreamUrl) || trimSlash(s.xtreamUrl),
    sharedVod: s.sharedVod !== false,
    liveExt: EXT.test(str(s.liveExt)) ? s.liveExt : 'ts',
    cacheMs: Math.max(0, Number(s.cacheSeconds) || 0) * 1000,
  };
  const configured = Boolean(cfg.url && cfg.user && cfg.pass);
  const timers = [];
  const every = (ms, fn) => { const t = setInterval(fn, ms); t.unref?.(); timers.push(t); };
  const later = (ms, fn) => { const t = setTimeout(fn, ms); t.unref?.(); timers.push(t); };

  // ---------------------------------------------------------------- Xtream

  const cache = new Map();
  async function xtream(params, { fresh = false } = {}) {
    if (!configured) throw new Error('IPTV is not set up yet – fill in the Dispatcharr settings in the admin panel.');
    const qs = new URLSearchParams({ username: cfg.user, password: cfg.pass, ...params });
    const key = qs.toString();
    const hit = cache.get(key);
    if (!fresh && hit && Date.now() - hit.t < cfg.cacheMs) return hit.data;
    const r = await fetch(`${cfg.url}/player_api.php?${qs}`, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`Dispatcharr answered ${r.status}`);
    const data = await r.json();
    cache.set(key, { t: Date.now(), data });
    return data;
  }

  // Images on Dispatcharr (logos, covers) are fetched through this plugin – Dispatcharr often
  // reports an address (e.g. Tailscale) that the TV cannot reach.
  const IMG_PATH = /^\/api\/(channels\/logos|vod)\//;
  function img(v) {
    const raw = clean(v, 1000);
    if (!raw) return null;
    try {
      const u = new URL(raw);
      if (IMG_PATH.test(u.pathname)) return `/plugins/${api.id}/img${u.pathname}${u.search}`;
      return /^https?:$/.test(u.protocol) ? raw : null;
    } catch {
      return null;
    }
  }

  const rating = (v) => (Number(v) > 0 ? Number(v) : null);

  // Turns Xtream entries into Couchmate items.
  const toItem = {
    live: (x) => ({
      id: `live:${str(x.stream_id)}`, kind: 'channel', live: true, title: clean(x.name, 200),
      image: img(x.stream_icon), number: Number(x.num) || null,
    }),
    movies: (x) => ({
      id: `movie:${str(x.stream_id)}:${EXT.test(str(x.container_extension)) ? x.container_extension : 'mp4'}`, kind: 'movie', action: 'open', view: 'film',
      title: cleanTitle(clean(x.name, 200)), image: img(x.stream_icon), description: clean(x.plot, 1000) || null,
      year: clean(x.year, 8) || (/[\[(]((?:19|20)\d{2})[\])]/.exec(str(x.name)) || [])[1] || null, genre: clean(x.genre, 100) || null, rating: rating(x.rating),
    }),
    series: (x) => ({
      id: `series:${str(x.series_id)}`, kind: 'series', action: 'open', view: 'show',
      title: cleanTitle(clean(x.name, 200)), image: img(x.cover), backdrop: img(asArray(x.backdrop_path)[0]),
      description: clean(x.plot, 1000) || null, year: clean(x.releaseDate || x.release_date, 10).slice(0, 4) || null,
      genre: clean(x.genre, 100) || null, rating: rating(x.rating),
    }),
  };

  const categories = async (kind) => asArray(await xtream({ action: KINDS[kind].cats }))
    .map((c) => ({ id: str(c.category_id), title: clean(c.category_name, 200) || 'Unknown' }))
    .filter((c) => ID.test(c.id));

  async function groupItems(kind, group) {
    const params = { action: KINDS[kind].items };
    if (group && group !== 'all') params.category_id = group;
    return asArray(await xtream(params)).map(toItem[kind]);
  }

  // ---------------------------------------------------------------- the whole catalogue (search, zapping)

  const lists = new Map(); // kind → { t, list, loading }
  /**
   * Every channel, film or series (for search and channel names). Once it has been read, an older list is given
   * straight away while a fresh one is read in the background – reading 27 000 films takes a while, and nobody
   * should wait for it in the middle of a search.
   */
  async function catalog(kind) {
    const hit = lists.get(kind);
    if (hit?.list && Date.now() - hit.t < SEARCH_TTL) return hit.list;
    if (hit?.list) { if (!hit.loading) refreshCatalog(kind, hit).catch(() => {}); return hit.list; }
    if (hit?.loading) return hit.loading;
    return refreshCatalog(kind, hit);
  }

  function refreshCatalog(kind, hit) {
    const loading = (async () => {
      const list = asArray(await xtream({ action: KINDS[kind].items })).map((x) => {
        const item = toItem[kind](x);
        return { item, category: str(x.category_id) || null, key: searchable(item.title) };
      });
      lists.set(kind, { t: Date.now(), list });
      return list;
    })();
    lists.set(kind, { ...hit, loading });
    return loading.catch((e) => {
      // Keep an older list if there is one; else forget it so the next search tries again.
      if (hit?.list) lists.set(kind, { t: hit.t, list: hit.list }); else lists.delete(kind);
      throw e;
    });
  }
  // Read them shortly after start, so the first search does not wait for it.
  const warmCatalogs = setTimeout(() => { if (configured) for (const k of Object.keys(KINDS)) catalog(k).catch(() => {}); }, 20 * 1000);
  warmCatalogs.unref?.();

  function rank(key, words, phrase) {
    if (!words.every((w) => key.includes(w))) return -1;
    if (key === phrase) return 0;
    if (key.startsWith(phrase)) return 1;
    if (words.every((w) => key.startsWith(w) || key.includes(' ' + w))) return 2;
    return 3;
  }

  async function search(q, limit = 40) {
    const phrase = searchable(q);
    const words = phrase.split(' ').filter(Boolean);
    if (!words.length) return { live: [], movies: [], series: [] };
    const out = {};
    await Promise.all(Object.keys(KINDS).map(async (kind) => {
      const list = await catalog(kind).catch(() => []);
      const seen = new Set();
      out[kind] = list
        .map((e) => ({ e, r: rank(e.key, words, phrase) }))
        .filter((x) => x.r >= 0 && !seen.has(x.e.item.id) && seen.add(x.e.item.id))
        .sort((a, b) => a.r - b.r || a.e.key.length - b.e.key.length)
        .slice(0, limit)
        .map((x) => x.e.item);
    }));
    return out;
  }

  // ---------------------------------------------------------------- programme guide

  async function shortEpg(streamId, limit = 6) {
    const d = await xtream({ action: 'get_short_epg', stream_id: streamId, limit });
    return asArray(d.epg_listings).map((e) => ({
      title: clean(b64(e.title), 200),
      description: clean(b64(e.description), 1000) || null,
      start: Number(e.start_timestamp) || 0,
      end: Number(e.stop_timestamp) || 0,
    }));
  }

  async function mapLimit(list, n, fn) {
    const out = new Array(list.length);
    let i = 0;
    const worker = async () => {
      while (i < list.length) {
        const k = i++;
        try { out[k] = await fn(list[k]); } catch { out[k] = null; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(n, list.length) }, worker));
    return out;
  }

  const liveId = (id) => (/^live:([A-Za-z0-9_-]{1,64})$/.exec(str(id)) || [])[1] || null;

  /** Now and next for many channels: { "live:1": [programmes] }. */
  async function epgFor(ids) {
    const nowSec = Date.now() / 1000;
    const wanted = ids.map((id) => [id, liveId(id)]).filter(([, sid]) => sid).slice(0, 200);
    const lists = await mapLimit(wanted, 12, ([, sid]) => shortEpg(sid));
    const names = await channelNames();
    const out = {};
    const empty = [];
    wanted.forEach(([id], k) => {
      const l = realOnly(lists[k], names.get(id)).filter((e) => e.end > nowSec).sort((a, b) => a.start - b.start).slice(0, 4);
      if (l.length) out[id] = l;
      else empty.push(id);
    });
    const byName = empty.length ? await namedGuide(empty) : {};
    Object.assign(out, byName);
    const still = empty.filter((id) => !byName[id]);
    if (still.length) Object.assign(out, await guessedGuide(still));
    return out;
  }

  /**
   * The full schedule for one channel. With recordings set up, every programme can be recorded (recordable – the
   * apps' own guides then open the view "record" on hold OK) and the booked ones are marked (recording).
   */
  async function guideFor(id) {
    const list = await scheduleFor(id);
    const sid = liveId(id);
    if (!dvr.enabled || !sid || !list.length) return list;
    const recs = await dvr.list().catch(() => []);
    return list.map((p) => ({ ...p, recordable: true, ...(dvr.findFor(recs, sid, p) ? { recording: true } : {}) }));
  }

  /** The full schedule for one channel (whatever Dispatcharr has, usually a couple of days). */
  async function scheduleFor(id) {
    const sid = liveId(id);
    if (!sid) return [];
    const nowSec = Date.now() / 1000;
    const real = realOnly(await shortEpg(sid, 200), (await channelNames()).get(id)).filter((e) => e.end > nowSec).slice(0, 120);
    if (real.length) return real;
    return (await namedGuide([id]))[id] || (await guessedGuide([id]))[id] || [];
  }

  const channelNames = async () => new Map((await catalog('live').catch(() => [])).map((e) => [e.item.id, e.item.title]));

  /**
   * Dispatcharr fills channels without a guide with blocks named after the channel ("dummy" programmes). Those
   * say nothing – left out, so the channel counts as having no guide.
   */
  function realOnly(list, channelName) {
    // NFC: "ä" can come as one character or as "a" + two dots – they look the same but would not compare equal.
    const plain = (v) => str(v).normalize('NFC').trim().toLowerCase();
    const name = plain(channelName);
    const l = list || [];
    if (!name || !l.length) return l;
    // Every one of its blocks carries the channel's name as title (with a made-up line as description, e.g.
    // "Early Bird Special"). A real guide never names every programme after the channel.
    return l.every((e) => plain(e.title) === name) ? [] : l;
  }

  // Channels Dispatcharr has no guide for: found by name in the provider's guide (see nameguide.mjs). The merged
  // guide when there is one (the provider's guide with its gaps filled from the fallback sources – the provider
  // often lists a channel without any programmes), read again each time it is rebuilt; else the provider's guide,
  // every 6 hours.
  const named = { byKey: new Map(), stats: null, builtAt: 0, building: null, error: null };
  const nameGuideUrl = () => str(s.guideUrl).trim() || str(s.epgPrimaryUrl).trim();
  async function refreshNameGuide() {
    if ((!nameGuideUrl() && !merge.gz) || s.nameGuide === false || named.building) return named.building;
    named.building = (async () => {
      try {
        const names = [...(await channelNames()).values()];
        if (!names.length) throw new Error('no channels yet');
        const { byKey, stats } = merge.gz ? nameGuideFrom(merge.gz, names) : await loadNameGuide(nameGuideUrl(), names);
        Object.assign(named, { byKey, stats, builtAt: Date.now(), error: null });
        api.log(`guide by channel name: ${stats.matched} of ${stats.names} channel names found in the provider's guide (${stats.seconds} s)`);
      } catch (e) {
        named.error = e.message;
        api.log(`could not read the guide for channels by name: ${e.message}`);
      } finally {
        named.building = null;
      }
    })();
    return named.building;
  }
  later(15000, refreshNameGuide);
  every(6 * 3600 * 1000, refreshNameGuide);

  async function namedGuide(ids) {
    if (!named.byKey.size) return {};
    const names = await channelNames();
    const nowSec = Date.now() / 1000;
    const out = {};
    for (const id of ids) {
      const l = (named.byKey.get(guideKey(names.get(id))) || []).filter((e) => e.end > nowSec);
      if (l.length) out[id] = l.slice(0, 120);
    }
    return out;
  }

  // A channel with no programme information at all gets a little from its name – only then, so a real guide
  // always wins (and it can be switched off): "N1 PPV SE [18:50 Tranås AIF - Kungälvs IK]" → that match at
  // 18:50, "24/7 Leif och Billy SE" → Leif och Billy all day.

  /** Seconds since 1970 for hh:mm today in the provider's time zone (tomorrow if that was over 12 h ago). */
  function zonedTime(h, m, tz) {
    const now = Date.now();
    let p;
    try {
      p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date(now)).map((x) => [x.type, x.value]));
    } catch { return null; } // an unknown time zone
    const offset = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(now / 60000) * 60000;
    let t = Date.UTC(+p.year, +p.month - 1, +p.day, h, m) - offset;
    if (t < now - 12 * 3600 * 1000) t += 24 * 3600 * 1000;
    return Math.round(t / 1000);
  }

  /** The show of a 24/7 channel: "24/7 Leif och Billy FHD SE [Multi-Sub]" → "Leif och Billy". */
  const showOf = (name) => str(name).replace(/^24\/7\s*/i, '').replace(/\[[^\]]*\]/g, ' ')
    .replace(/(\s+(FHD|UHD|HD|SD|4K|SE|NO|DK|FI|UK|US|[A-Z]{2}))+\s*$/, '').replace(/\s{2,}/g, ' ').trim();

  async function guessedGuide(ids) {
    if (s.guessGuide === false) return {};
    const names = await channelNames();
    const tz = str(s.guideTimeZone) || 'Europe/Stockholm';
    const nowSec = Math.floor(Date.now() / 1000);
    const out = {};
    for (const id of ids) {
      const name = str(names.get(id));
      const event = /\[(\d{1,2})[:.](\d{2})\s+([^\]]+)\]/.exec(name);
      if (event) {
        const start = zonedTime(Number(event[1]), Number(event[2]), tz);
        if (start) {
          const end = start + 150 * 60; // matches and events: about two and a half hours
          if (end > nowSec) out[id] = [{ title: clean(event[3], 200), description: null, start, end }];
        }
        continue;
      }
      if (/^24\/7\s/i.test(name)) {
        const show = showOf(name);
        const start = nowSec - (nowSec % 3600);
        if (show) out[id] = [{ title: show, description: null, start, end: start + 24 * 3600 }];
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- series

  async function seriesInfo(seriesId, { fresh = false } = {}) {
    const d = await xtream({ action: 'get_series_info', series_id: seriesId }, { fresh });
    const info = d.info || {};
    const eps = d.episodes;
    const groups = Array.isArray(eps) ? eps.map((v) => [null, v]) : Object.entries(eps || {});
    const seasons = new Map();
    for (const [key, value] of groups) {
      const list = Array.isArray(value) ? value : value && typeof value === 'object' && 'id' in value ? [value] : [];
      for (const e of list) {
        const season = Number(e.season ?? key ?? 0) || 0;
        const num = Number(e.episode_num) || 0;
        const ext = EXT.test(str(e.container_extension)) ? e.container_extension : 'mp4';
        if (!ID.test(str(e.id))) continue;
        if (!seasons.has(season)) seasons.set(season, []);
        seasons.get(season).push({
          id: `episode:${str(e.id)}:${ext}:${seriesId}`,
          season,
          episode: num,
          label: `S${pad2(season)}E${pad2(num)}`,
          name: clean(e.title, 200) || null,
          image: img(e.info?.movie_image),
          description: clean(e.info?.plot, 1000) || null,
          duration: Number(e.info?.duration_secs) || null,
        });
      }
    }
    return {
      id: seriesId,
      title: clean(info.name, 200),
      image: img(info.cover),
      backdrop: img(asArray(info.backdrop_path)[0]),
      description: clean(info.plot, 1500) || null,
      year: clean(info.releaseDate || info.release_date, 10).slice(0, 4) || null,
      genre: clean(info.genre, 100) || null,
      rating: rating(info.rating),
      seasons: [...seasons.entries()].sort((a, b) => a[0] - b[0]).map(([season, list]) => ({ season, episodes: list.sort((a, b) => a.episode - b.episode) })),
    };
  }

  const episodeItem = (info, e) => ({
    id: e.id,
    kind: 'episode',
    title: e.name || api.t('Episode {n}', { n: e.episode }),
    subtitle: e.label,
    image: e.image || info.image,
    description: e.description,
    duration: e.duration,
  });

  /** 754 → "12:34", 3754 → "1:02:34". */
  const clock = (sec) => {
    const s = Math.max(0, Math.round(sec));
    const two = (n) => String(n).padStart(2, '0');
    return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
  };

  /**
   * How far the room got in a series' episodes (the server keeps it for every plugin – api.watched).
   * Seen = to the last few minutes (the credits); started = at least half a minute in.
   */
  function watchProgress(info) {
    const all = info.seasons.flatMap((x) => x.episodes.map((e) => ({ e, season: x.season })));
    const w = typeof api.watched === 'function' ? api.watched(all.map(({ e }) => e.id)) : {};
    const of = (e) => {
      const x = w[e.id];
      if (!x) return { seen: false, started: false, position: 0, duration: e.duration || 0, at: 0 };
      const duration = x.duration || e.duration || 0;
      const seen = x.finished || (duration > 0 && duration - x.position <= Math.min(300, duration * 0.08));
      return { seen, started: !seen && x.position >= 30, position: Math.round(x.position), duration, at: x.at || 0, by: x.by || null };
    };
    return {
      of,
      target() {
        // The one you were in the middle of most recently.
        const paused = all.map((a) => ({ ...a, p: of(a.e) })).filter((a) => a.p.started).sort((a, b) => b.p.at - a.p.at)[0];
        if (paused) return { e: paused.e, season: paused.season, paused: true, position: paused.p.position };
        // Otherwise the first episode after the last one you saw (extras left out).
        const main = all.filter((a) => a.season);
        let last = -1;
        main.forEach((a, i) => { if (of(a.e).seen) last = i; });
        const next = last >= 0 ? main[last + 1] : null;
        return next ? { e: next.e, season: next.season, paused: false, position: 0 } : null;
      },
    };
  }

  /** The episode after this one (continues with the next season after the last episode). */
  async function nextEpisode(id) {
    const m = /^episode:([^:]+):[^:]+:([A-Za-z0-9_-]{1,64})$/.exec(id);
    if (!m) return null;
    const info = await seriesInfo(m[2]);
    const all = info.seasons.flatMap((x) => x.episodes);
    const i = all.findIndex((e) => e.id === id);
    if (i < 0 || i + 1 >= all.length) return null;
    const e = all[i + 1];
    return { ...episodeItem(info, e), title: info.title, subtitle: [e.label, e.name].filter(Boolean).join(' · ') };
  }

  // ---------------------------------------------------------------- streams

  const upstream = (seg, id, ext, base = cfg.url) => `${base}/${seg}/${encodeURIComponent(cfg.user)}/${encodeURIComponent(cfg.pass)}/${id}.${ext}`;

  /** Where the apps fetch the stream: through this plugin (proxy) or straight from Dispatcharr (direct). */
  const streamUrl = (seg, id, ext) => (cfg.mode === 'direct' ? upstream(seg, id, ext, cfg.publicUrl) : `/plugins/${api.id}/stream/${seg}/${id}.${ext}`);

  // The movie/episode playing in the room is downloaded ONCE and shared with every viewer.
  let shared = null;
  function sharedFor(seg, id, ext) {
    if (!cfg.sharedVod || cfg.mode !== 'proxy' || seg === 'live') return null;
    const m = api.room.state().media;
    const itemId = seg === 'movie' ? `movie:${id}:${ext}` : null;
    const playing = m?.plugin === api.id && (m.id === itemId || (seg === 'series' && m.id.startsWith(`episode:${id}:${ext}:`)));
    if (!playing) return null;
    const key = `${seg}-${id}`;
    if (shared?.key !== key) {
      shared?.close();
      shared = new SharedVod(key, upstream(seg, id, ext), api.cacheDir, { lookahead: 16 * 1024 * 1024, log: api.log });
    }
    return shared;
  }
  api.on('state', ({ state }) => {
    const m = state.media;
    if (!shared) return;
    const [seg, id] = shared.key.split('-');
    const still = m?.plugin === api.id && (seg === 'movie' ? m.id.startsWith(`movie:${id}:`) : m.id.startsWith(`episode:${id}:`));
    if (!still) { shared.close(); shared = null; }
  });

  api.route('GET', '/stream/*', async (req, res, { path: rest }) => {
    const m = /^(live|movie|series)\/([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9]{1,8})$/.exec(rest);
    if (!m) { res.writeHead(400); return res.end(); }
    const sv = sharedFor(m[1], m[2], m[3]);
    if (sv && (await sv.serve(req, res))) return;
    return api.proxy(req, res, upstream(m[1], m[2], m[3]));
  });

  api.route('GET', '/img/*', (req, res, { path: rest, query }) => {
    const upPath = `/${rest}`;
    if (!IMG_PATH.test(upPath) || upPath.includes('..')) { res.writeHead(400); return res.end(); }
    const q = new URLSearchParams(query);
    q.delete('pin');
    const qs = q.toString();
    return api.proxy(req, res, cfg.url + upPath + (qs ? `?${qs}` : ''), { 'cache-control': 'public, max-age=86400' });
  });

  // ---------------------------------------------------------------- merged programme guide (for Dispatcharr)

  const epg = {
    primaryUrl: str(s.epgPrimaryUrl),
    countries: str(s.epgFallbackCountries || 'auto').toLowerCase(),
    template: str(s.epgFallbackTemplate),
    extraUrls: str(s.epgFallbackUrl).split(',').map((u) => u.trim()).filter(Boolean),
    refreshMs: Math.max(1, Number(s.epgMergeHours) || 3) * 3600 * 1000,
    extraMap: Object.fromEntries(str(s.epgFallbackMap).split(',').map((x) => x.split('=').map((y) => y.trim())).filter((x) => x.length === 2 && x[0] && x[1])),
  };
  const epgFile = path.join(api.dataDir, 'merged-epg.xml.gz');
  const merge = { gz: null, stats: null, builtAt: 0, building: null, error: null };
  try {
    merge.gz = fs.readFileSync(epgFile);
    merge.builtAt = fs.statSync(epgFile).mtimeMs;
  } catch { /* not built yet */ }

  /** The countries among the channels, from the end of their names ("V Sport Motor FHD SE" → "se"). */
  async function epgCountries() {
    if (epg.countries !== 'auto') return epg.countries.split(',').map((c) => c.trim()).filter(Boolean);
    try {
      const counts = {};
      for (const x of asArray(await xtream({ action: 'get_live_streams' }))) {
        const m = /\b([A-Z]{2})\s*(?:\[[^\]]*\]\s*)*$/.exec(clean(x.name, 200));
        if (m) counts[m[1].toLowerCase()] = (counts[m[1].toLowerCase()] || 0) + 1;
      }
      // Countries with at least three channels (a single name that happens to end in two capitals does not count).
      const list = Object.entries(counts).filter(([, n]) => n >= 3).map(([c]) => c);
      return list.length ? list : ['se'];
    } catch {
      return ['se'];
    }
  }

  async function rebuildEpg() {
    if (!epg.primaryUrl) return;
    if (merge.building) return merge.building;
    merge.building = (async () => {
      try {
        const countries = await epgCountries();
        const fallbackUrls = [...new Set([...countries.map((c) => epg.template.replace('{CC}', c.toUpperCase())), ...epg.extraUrls])];
        const { xml, stats } = await buildMergedEpg({ primaryUrl: epg.primaryUrl, fallbackUrls, extraMap: epg.extraMap, log: api.log });
        stats.countries = countries;
        const gz = zlib.gzipSync(xml);
        fs.writeFileSync(epgFile, gz);
        Object.assign(merge, { gz, stats, builtAt: Date.now(), error: null });
        refreshNameGuide();
      } catch (e) {
        merge.error = e.message;
        api.log(`could not build the merged guide: ${e.message}`);
      } finally {
        merge.building = null;
      }
    })();
    return merge.building;
  }

  api.route('GET', '/epg/merged.xml.gz', async (req, res) => {
    if (!epg.primaryUrl) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('No primary guide is set in the IPTV plugin settings.'); }
    if (!merge.gz) await rebuildEpg();
    else if (Date.now() - merge.builtAt > epg.refreshMs) rebuildEpg();
    if (!merge.gz) { res.writeHead(503, { 'content-type': 'text/plain' }); return res.end('The guide is being built – try again in a moment.'); }
    res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8', 'content-encoding': 'gzip', 'cache-control': 'no-store', 'content-length': merge.gz.length });
    res.end(merge.gz);
  });

  if (epg.primaryUrl) {
    later(5000, () => { if (!merge.gz || Date.now() - merge.builtAt > epg.refreshMs) rebuildEpg(); });
    every(epg.refreshMs, rebuildEpg);
  }

  // Status page for the admin panel.
  const esc = (v) => str(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  api.route('GET', '/admin', (req, res) => {
    const st = merge.stats;
    const ago = merge.builtAt ? new Date(merge.builtAt).toLocaleString('en-GB') : 'never';
    const rows = st ? Object.entries(st.filled || {}).slice(0, 25).map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td class="num">${v} programmes</td></tr>`).join('') : '';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>IPTV – Couchmate</title><link rel="stylesheet" href="/admin/admin.css"></head><body><main class="main" style="max-width:900px;margin:0 auto">
<div class="page-head"><h2>IPTV</h2><p>Connection to Dispatcharr and the merged programme guide.</p></div>
<div class="grid">
<section class="card"><h3>Dispatcharr</h3><dl class="kv">
  <dt>Address</dt><dd>${esc(cfg.url || 'not set')}</dd><dt>Stream mode</dt><dd>${esc(cfg.mode)}</dd>
  <dt>Shared download</dt><dd>${shared ? `${(shared.downloadedBytes() / 1e6).toFixed(0)} MB${shared.size ? ` of ${(shared.size / 1e6).toFixed(0)} MB` : ''}` : 'nothing right now'}</dd>
</dl></section>
<section class="card"><h3>Merged guide</h3>${!epg.primaryUrl ? '<p class="muted">No primary guide is set. Add your provider\'s XMLTV link in the plugin settings.</p>' : `<dl class="kv">
  <dt>Built</dt><dd>${merge.building ? 'building now…' : esc(ago)}</dd>
  <dt>For Dispatcharr</dt><dd><code>/plugins/${api.id}/epg/merged.xml.gz?pin=&lt;PIN&gt;</code></dd>
  ${st ? `<dt>Countries</dt><dd>${esc((st.countries || []).join(', ').toUpperCase())}</dd><dt>Matched channels</dt><dd>${st.matchedChannels}</dd><dt>Programmes filled</dt><dd>${st.addedProgrammes}</dd><dt>Channels added</dt><dd>${st.addedChannels ?? 0}</dd>` : ''}
  <dt>Found by channel name</dt><dd>${s.nameGuide === false ? 'switched off' : named.building ? 'reading now…' : named.stats ? `${named.stats.matched} of ${named.stats.names} channel names (for channels Dispatcharr has no guide for)` : esc(named.error || 'not read yet')}</dd>
  ${merge.error ? `<dt>Error</dt><dd class="error">${esc(merge.error)}</dd>` : ''}
</dl><form method="post" action="admin/rebuild" style="margin-top:12px"><button class="btn primary">Rebuild now</button></form>`}</section>
${rows ? `<section class="card wide"><h3>Channels with the most filled in</h3><div class="table-wrap"><table><tbody>${rows}</tbody></table></div></section>` : ''}
</div></main></body></html>`);
  }, { auth: 'admin' });
  api.route('POST', '/admin/rebuild', async (req, res) => {
    await rebuildEpg();
    res.writeHead(303, { location: `/plugins/${api.id}/admin` });
    res.end();
  }, { auth: 'admin' });
  api.link('Status and merged guide', `/plugins/${api.id}/admin`);

  // ---------------------------------------------------------------- what the apps see

  const LIVE_PLAYER = {
    // ◀ previous channel, ▶ next (channel_up = up the list), ▲ the channel list, ▼ the settings (as in every plugin).
    keys: { ok: 'channels', up: 'channels', down: 'settings', left: 'channel_up', right: 'channel_down' },
    channels: true,
    guide: true,
    settings: [{ type: 'audio', title: api.t('Audio') }, { type: 'subtitles', title: api.t('Subtitles') }],
    overlay: liveOverlay(api.t),
  };
  const VOD_PLAYER = {
    keys: { ok: 'pause', up: 'info', down: 'settings', left: 'seek_back', right: 'seek_forward' },
    settings: [{ type: 'audio', title: api.t('Audio') }, { type: 'subtitles', title: api.t('Subtitles') }],
  };
  // Episodes: "next episode" shows 10 s before the end; the apps buffer it meanwhile and it follows straight on.
  const EPISODE_PLAYER = { ...VOD_PLAYER, upNextBefore: 10 };

  // ---------------------------------------------------------------- recordings (Dispatcharr's DVR)

  const dvr = createDvr({ base: cfg.url, key: str(s.dvrApiKey).trim() });
  const pad = (v, d) => Math.max(0, Math.min(60, Number.isFinite(Number(v)) && str(v) !== '' ? Number(v) : d));
  // Times in the guide's time zone, written the same in every language: "29/11 10:10".
  const timeParts = (sec) => {
    try {
      return Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: str(s.guideTimeZone) || 'Europe/Stockholm', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date(sec * 1000)).map((x) => [x.type, x.value]));
    } catch {
      const d = new Date(sec * 1000);
      return { day: d.getUTCDate(), month: d.getUTCMonth() + 1, hour: pad2(d.getUTCHours()), minute: pad2(d.getUTCMinutes()) };
    }
  };
  const hhmm = (sec) => { const p = timeParts(sec); return `${p.hour}:${p.minute}`; };
  const dayTime = (sec) => { const p = timeParts(sec); return `${p.day}/${p.month} ${p.hour}:${p.minute}`; };

  /** A recording as an item for the apps. */
  async function recordingItems() {
    const recs = await dvr.list({ fresh: true });
    const names = await channelNames();
    const items = recs.map((r) => {
      const channel = names.get(`live:${r.channel}`) || api.t('Channel {n}', { n: r.channel });
      const when = `${dayTime(r.programStart)}–${hhmm(r.programEnd)}`;
      const it = {
        id: `rec:${r.id}`, recId: r.id, kind: 'movie',
        title: r.title || channel, subtitle: `${channel} · ${when}`, rowSub: `${channel} · ${when}`,
        description: r.description, ready: r.status === 'completed', live: r.status === 'recording',
      };
      if (r.status === 'scheduled') { it.state = api.t('Booked'); it.stateLong = api.t('Booked – it records by itself, also when nobody is watching.'); it.removeLabel = api.t('Cancel the recording'); }
      else if (r.status === 'recording') { it.state = api.t('Recording now'); it.stateLong = api.t('Recording now – it can be played when it is done.'); it.removeLabel = api.t('Stop and remove'); }
      else if (r.status === 'failed') { it.state = api.t('Failed'); it.stateLong = api.t('The recording failed or its file is gone.'); it.removeLabel = api.t('Remove'); }
      else it.removeLabel = api.t('Remove');
      return it;
    });
    // How far the room got, like films: seen, or where to carry on.
    const ready = items.filter((i) => i.ready);
    const w = ready.length && typeof api.watched === 'function' ? api.watched(ready.map((i) => i.id)) : {};
    for (const it of ready) {
      const x = w[it.id];
      if (!x) continue;
      if (x.finished || (x.duration && x.duration - x.position < 120)) it.seen = true;
      else if (x.position >= 30) {
        it.resume = Math.round(x.position);
        if (x.duration) it.progress = Math.min(1, x.position / x.duration).toFixed(3);
        it.state = api.t('Continue from {time}', { time: clock(x.position) });
      }
    }
    return items;
  }

  /** Hold OK on a programme: book it, or cancel the booking. Answers with a short notice. */
  async function recordToggle(params) {
    const sid = liveId(str(params.channel));
    const start = Number(params.start), end = Number(params.end);
    if (!sid || !(end > start)) return noticeView(api.t, { title: api.t('Nothing to record here.') });
    const p = (await scheduleFor(`live:${sid}`)).find((x) => x.start === start) || { start, end, title: api.t('Recording'), description: null };
    const channel = (await channelNames()).get(`live:${sid}`) || '';
    const when = `${dayTime(p.start)}–${hhmm(p.end)}`;
    try {
      const recs = await dvr.list({ fresh: true });
      const hit = dvr.findFor(recs, sid, p);
      if (hit?.status === 'scheduled') {
        await dvr.remove(hit.id);
        return noticeView(api.t, { title: api.t('Recording cancelled'), lines: [p.title, `${channel} · ${when}`] });
      }
      if (hit?.status === 'recording') return noticeView(api.t, { title: api.t('Already recording'), lines: [p.title, api.t('It is under Recordings – remove it there to stop it.')] });
      if (hit?.status === 'completed') return noticeView(api.t, { title: api.t('Already recorded'), lines: [p.title, api.t('It is under Recordings.')] });
      await dvr.book(sid, p, { before: pad(s.recordBefore, 2), after: pad(s.recordAfter, 5) });
      api.menuChanged();
      return noticeView(api.t, {
        title: p.start <= Date.now() / 1000 ? api.t('● Recording now') : api.t('● Recording booked'),
        lines: [p.title, `${channel} · ${when}`, api.t('It records by itself, also when nobody is watching. Find it under Recordings.')],
      });
    } catch (e) {
      api.log(`recording: ${e.message}`);
      return noticeView(api.t, { title: api.t('Could not book the recording'), lines: [e.message] });
    }
  }

  api.route('GET', '/rec/*', async (req, res, { path: rest }) => {
    const id = /^(\d{1,10})$/.exec(rest || '')?.[1];
    if (!id || !dvr.enabled) { res.writeHead(404); return res.end(); }
    return dvr.stream(req, res, id);
  });

  api.source({
    name: 'IPTV',
    icon: ICONS.live,
    // Only the entries that have something to show (none until Dispatcharr is set up).
    async menu() {
      if (!configured) return [];
      const entries = [
        { id: 'live', title: api.t('Live TV'), icon: ICONS.live },
        { id: 'movies', title: api.t('Movies'), icon: ICONS.movies },
        { id: 'series', title: api.t('Series'), icon: ICONS.series },
      ];
      const counts = await Promise.all(entries.map((e) => catalog(e.id).then((l) => l.length).catch(() => 0)));
      const out = entries.filter((_, i) => counts[i] > 0);
      // Recordings only once there is one (booked, recording or ready).
      if (dvr.enabled && (await dvr.list().catch(() => [])).length) out.push({ id: 'recordings', title: api.t('Recordings'), icon: ICONS.recordings });
      return out;
    },
    player: VOD_PLAYER,

    /** The plugin's own views: live, movies, series (the menu entries) and show (one series). */
    async view(id, params) {
      const message = (text) => ({ type: 'column', padding: 20, children: [{ type: 'text', text, style: 'dim' }] });
      if (!configured) return message(api.t('IPTV is not set up yet. Fill in the Dispatcharr settings in the admin panel.'));
      if (id === 'live') return liveView(api.t, await categories('live'), { dvr: dvr.enabled });
      if (id === 'record') return recordToggle(params || {});
      if (id === 'recordings') {
        try { return recordingsView(api.t, await recordingItems()); } catch (e) { return message(e.message); }
      }
      if (id === 'recording' || id === 'recording-remove') {
        const items = await recordingItems().catch(() => []);
        const item = items.find((i) => i.recId === str(params?.id));
        if (!item) return noticeView(api.t, { title: api.t('That recording is gone.') });
        if (id === 'recording') return recordingView(api.t, item);
        try {
          await dvr.remove(item.recId);
          api.menuChanged();
          return noticeView(api.t, { title: item.ready ? api.t('Recording removed') : api.t('Recording cancelled'), lines: [item.title, item.rowSub], backs: 2 });
        } catch (e) {
          return noticeView(api.t, { title: api.t('Could not remove it'), lines: [e.message] });
        }
      }
      if (id === 'movies' || id === 'series') return postersView(api.t, id, await categories(id));
      if (id === 'show') {
        const m = /^series:([A-Za-z0-9_-]{1,64})$/.exec(str(params.id));
        if (!m) return message(api.t('Nothing here.'));
        const info = await seriesInfo(m[1]);
        const item = { id: params.id, kind: 'series', action: 'open', view: 'show', title: info.title, image: info.image, backdrop: info.backdrop, description: info.description, year: info.year, genre: info.genre, rating: info.rating };
        const progress = watchProgress(info);
        const episode = (e) => {
          const it = { ...episodeItem(info, e), minutes: e.duration ? Math.max(1, Math.round(e.duration / 60)) : null };
          const p = progress.of(e);
          if (p.seen) it.seen = true;
          else if (p.started) {
            it.resume = p.position; // OK on it carries on where you were
            it.resumeLabel = clock(p.position);
            if (p.duration) {
              it.progress = Math.min(1, p.position / p.duration).toFixed(3);
              // Like the history: "29 min remaining", who started it and when.
              const left = Math.max(1, Math.round((p.duration - p.position) / 60));
              it.left = left >= 60 ? api.t('{h} h {m} min remaining', { h: Math.floor(left / 60), m: left % 60 }) : api.t('{m} min remaining', { m: left });
            }
            if (p.by) it.startedBy = api.t('{name} started it', { name: p.by });
            if (p.at) it.lastAt = Math.round(p.at / 1000);
          }
          return it;
        };
        // Where to carry on: the episode you were in the middle of, else the first one after the last you saw.
        const target = progress.target();
        return seriesView(api.t, {
          seasons: info.seasons.map((x) => ({
            id: String(x.season),
            title: x.season ? api.t('Season {n}', { n: x.season }) : api.t('Extras'),
            items: x.episodes.map(episode),
          })),
          start: target ? { season: String(target.season), episode: target.e.id } : null,
        }, item);
      }
      if (id === 'film') {
        const m = /^movie:([A-Za-z0-9_-]{1,64}):([A-Za-z0-9]{1,8})$/.exec(str(params.id));
        if (!m) return message(api.t('Nothing here.'));
        const hit = (await catalog('movies').catch(() => [])).find((e) => e.item.id === params.id)?.item;
        // More about the film (backdrop, length, director, cast) – the view works without it.
        const d = await xtream({ action: 'get_vod_info', vod_id: m[1] }).catch(() => null);
        const i = d?.info || {};
        const seconds = Number(i.duration_secs) || 0;
        const director = clean(i.director, 200);
        const cast = clean(i.cast || i.actors, 400);
        const item = {
          id: params.id, kind: 'movie', action: 'open', view: 'film',
          title: hit?.title || cleanTitle(clean(d?.movie_data?.name || i.name, 200)) || api.t('Film'),
          image: hit?.image || img(i.movie_image || i.cover_big),
          backdrop: img(asArray(i.backdrop_path)[0]) || null,
          description: clean(i.plot || i.description, 1500) || hit?.description || null,
          year: hit?.year || clean(i.releasedate || i.release_date, 10).slice(0, 4) || null,
          genre: hit?.genre || clean(i.genre, 100) || null,
          rating: hit?.rating || rating(i.rating),
          length: seconds ? (seconds >= 3600 ? api.t('{h} h {m} min', { h: Math.floor(seconds / 3600), m: Math.round(seconds / 60) % 60 }) : api.t('{m} min', { m: Math.round(seconds / 60) })) : null,
          director: director ? api.t('Director: {name}', { name: director }) : null,
          cast: cast ? api.t('Cast: {names}', { names: cast }) : null,
        };
        // How far the room got (the same rules as for episodes).
        const film = { id: params.id, duration: seconds };
        const progress = watchProgress({ seasons: [{ season: 1, episodes: [film] }] }).of(film);
        let p = null;
        if (progress.seen) p = { seen: true };
        else if (progress.started) {
          p = { started: true, position: progress.position, label: clock(progress.position), by: progress.by, at: progress.at ? Math.round(progress.at / 1000) : null };
          if (progress.duration) {
            p.progress = Math.min(1, progress.position / progress.duration).toFixed(3);
            const left = Math.max(1, Math.round((progress.duration - progress.position) / 60));
            p.left = left >= 60 ? api.t('{h} h {m} min remaining', { h: Math.floor(left / 60), m: left % 60 }) : api.t('{m} min remaining', { m: left });
          }
        }
        return filmView(api.t, item, p);
      }
      return message(api.t('Nothing here.'));
    },

    async data(name, params) {
      if (name === 'group') {
        if (!KINDS[params.menu]) return [];
        return groupItems(params.menu, str(params.group));
      }
      if (name === 'epg') return epgFor(str(params.ids).split(',').slice(0, 200));
      if (name === 'guide') return guideFor(str(params.id));
      if (name === 'now') {
        // For the player's overlay: the channel's number and what is on now and next.
        const id = str(params.id);
        const nowSec = Date.now() / 1000;
        const list = (await epgFor([id]))[id] || [];
        const hit = (await catalog('live').catch(() => [])).find((e) => e.item.id === id)?.item;
        return { number: hit?.number || null, now: list.find((p) => p.start <= nowSec && p.end > nowSec) || null, next: list.find((p) => p.start > nowSec) || null };
      }
      if (name === 'channels') {
        // The channels to zap between: the same category as the channel that is playing.
        const list = await catalog('live');
        const cat = list.find((e) => e.item.id === str(params.id))?.category;
        return cat ? list.filter((e) => e.category === cat).map((e) => e.item) : [];
      }
      return null;
    },

    async search(q) {
      const r = await search(q);
      return {
        sections: [
          { id: 'live', title: api.t('Live TV'), style: 'channels', items: r.live },
          { id: 'movies', title: api.t('Movies'), style: 'poster', items: r.movies },
          { id: 'series', title: api.t('Series'), style: 'poster', items: r.series },
        ],
      };
    },

    async resolve(id) {
      let m;
      if ((m = /^live:([A-Za-z0-9_-]{1,64})$/.exec(id))) {
        const hit = (await catalog('live').catch(() => [])).find((e) => e.item.id === id)?.item;
        return { url: streamUrl('live', m[1], cfg.liveExt), type: cfg.liveExt === 'm3u8' ? 'hls' : 'file', live: true, kind: 'channel', title: hit?.title, image: hit?.image, player: LIVE_PLAYER };
      }
      if ((m = /^rec:(\d{1,10})$/.exec(id))) {
        const item = (await recordingItems()).find((i) => i.recId === m[1]);
        if (!item) throw new Error('That recording is gone');
        if (!item.ready) throw new Error(item.live ? 'Still recording – it can be played when it is done' : 'This recording cannot be played');
        return { url: `/plugins/${api.id}/rec/${m[1]}`, type: 'file', live: false, kind: 'movie', title: item.title, subtitle: item.subtitle, player: VOD_PLAYER };
      }
      if ((m = /^movie:([A-Za-z0-9_-]{1,64}):([A-Za-z0-9]{1,8})$/.exec(id))) {
        const hit = (await catalog('movies').catch(() => [])).find((e) => e.item.id === id)?.item;
        return { url: streamUrl('movie', m[1], m[2]), type: 'file', live: false, kind: 'movie', title: hit?.title, image: hit?.image, player: VOD_PLAYER };
      }
      if ((m = /^episode:([A-Za-z0-9_-]{1,64}):([A-Za-z0-9]{1,8}):([A-Za-z0-9_-]{1,64})$/.exec(id))) {
        const info = await seriesInfo(m[3]).catch(() => null);
        const e = info?.seasons.flatMap((x) => x.episodes).find((x) => x.id === id);
        return {
          url: streamUrl('series', m[1], m[2]), type: 'file', live: false, kind: 'episode',
          title: info?.title, subtitle: e ? [e.label, e.name].filter(Boolean).join(' · ') : undefined, image: e?.image || info?.image,
          player: EPISODE_PLAYER,
        };
      }
      throw new Error('Unknown item');
    },

    next: (id) => nextEpisode(id),

    /** Episodes of a favourite series, so the server can flag new ones. */
    async episodes(id) {
      const m = /^series:([A-Za-z0-9_-]{1,64})$/.exec(id);
      if (!m) return [];
      const info = await seriesInfo(m[1], { fresh: true });
      return info.seasons.flatMap((x) => x.episodes.map((e) => ({ id: e.id, label: e.label })));
    },
  });

  // Recordings in the menu only while there are any: checked every minute, so it also follows recordings removed
  // in Dispatcharr itself.
  if (dvr.enabled) {
    let hadAny = null;
    const check = async () => {
      const list = await dvr.list({ fresh: true }).catch(() => null);
      if (!list) return;
      const any = list.length > 0;
      if (any !== hadAny) api.menuChanged(); // also the first time: the menu may be from before a restart
      hadAny = any;
    };
    later(20000, check);
    every(60000, check);
  }

  // Warm up the search catalogue so the first search is quick (and keep it warm).
  if (configured) {
    // When the catalogue changes (e.g. the first movies appear), the menu follows.
    const warm = () => Promise.all(Object.keys(KINDS).map((kind) => catalog(kind).catch((e) => api.log(`catalogue ${kind}: ${e.message}`))))
      .then(() => api.menuChanged());
    later(2000, warm);
    every(SEARCH_TTL - 60_000, warm);
  } else {
    api.log('not set up yet – fill in the Dispatcharr settings in the admin panel');
  }

  return () => {
    timers.forEach((t) => { clearInterval(t); clearTimeout(t); });
    shared?.close();
    shared = null;
  };
}
