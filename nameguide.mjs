// The programme guide by channel name, for channels Dispatcharr has no guide for.
//
// Dispatcharr only gives a channel a guide when it is mapped to one, and its automatic channel sync clears every
// mapping the provider does not send a guide id for – after each M3U refresh most channels have none. So a channel
// is found by its name instead, in the merged guide (the provider's guide, with the channels and programmes the
// fallback sources add): "SWE| KANAL 5" ≈ "SWE| KANAL 5 HD" ≈ "[KANL5HD] KANAL 5 HD" (a Swedish channel).
//
// Names are compared within a country only, without quality tags, spaces or punctuation ("TV 10" = "TV10"). When
// nothing has exactly that name, "sport" may be missing on one side ("V MOTOR" = "V Sport Motor"). No looser
// guessing than that – no guide rather than a wrong one.

import zlib from 'node:zlib';

// Words that only say how the channel is sent, not which channel it is.
const NOISE = new Set(['hd', 'fhd', 'uhd', 'sd', '4k', '8k', 'hevc', 'h265', 'h264', 'raw', 'backup', '50fps', '60fps', 'sweden', 'sverige']);
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'");

// The provider writes the country in front of the name, and not always the same way: "SWE| SF-KANALEN" in the
// channel list is "SE| SF-KANALEN" in its guide.
const COUNTRY = { swe: 'se', sve: 'se', nor: 'no', dnk: 'dk', den: 'dk', fin: 'fi', gbr: 'uk', gb: 'uk', usa: 'us', deu: 'de', ger: 'de', nld: 'nl', fra: 'fr', esp: 'es', ita: 'it', pol: 'pl', tur: 'tr' };
const COUNTRY_AT_END = /^(se|no|dk|fi|uk|de|nl|pl|us|fr|es|it)$/;

/**
 * "SWE| KANAL 5 HD ᴿᴬᵂ" → "se|kanal5". `idCountry`: the country of a guide channel's id ("Kanal5.se"), used
 * when the name itself has none.
 */
export function guideKey(name, idCountry = '') {
  let n = decode(String(name || '')).normalize('NFKC').toLowerCase(); // "ᴿᴬᵂ" → "raw", composed "ä"
  let cc = '';
  const prefix = /^\s*([a-z]{2,4})\s*\|\s*/.exec(n);
  if (prefix) { cc = COUNTRY[prefix[1]] || prefix[1]; n = n.slice(prefix[0].length); }
  const words = n.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/[^a-z0-9åäöæøüéèáàíóúñç]+/g, ' ').split(' ').filter((w) => w && !NOISE.has(w));
  // "V Sport Motor FHD SE" – a country at the end.
  if (!cc && words.length > 1 && COUNTRY_AT_END.test(words[words.length - 1])) cc = words.pop();
  if (!cc) cc = idCountry;
  const rest = words.join('');
  return rest ? `${cc}|${rest}` : '';
}
const loose = (k) => k.replace(/sport(?!s)/g, '');
const countryOfId = (id) => ((/\.([a-z]{2,3})$/i.exec(id) || [])[1] || '').toLowerCase();

/** "20261108054400 +0100" → seconds since 1970. */
function xmltvSeconds(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?/.exec(s || '');
  if (!m) return NaN;
  let t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) / 1000;
  if (m[7]) t -= (m[7][0] === '-' ? -1 : 1) * (Number(m[7].slice(1, 3)) * 60 + Number(m[7].slice(3, 5))) * 60;
  return t;
}

const attr = (tag, name) => (new RegExp(`\\b${name}="([^"]*)"`).exec(tag) || [])[1] || '';
const text = (body, tag) => decode(((new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`)).exec(body) || [])[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '').trim();

/**
 * Fetches an XMLTV and returns the programmes of the channels named in `names` (channel names from the provider's
 * list): Map guideKey → [{ title, description, start, end }] (seconds, sorted, only what has not ended).
 */
export async function loadNameGuide(url, names, { timeoutMs = 180000 } = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'Couchmate-EPG/1.0' } });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return nameGuideFrom(Buffer.from(await r.arrayBuffer()), names);
}

/** The same from an XMLTV already at hand (plain or gzipped), e.g. the merged guide. */
export function nameGuideFrom(buf, names) {
  const t0 = Date.now();
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
  const xml = buf.toString('utf8');
  const now = Date.now() / 1000;

  // Every programme that has not ended, per guide channel.
  const progs = new Map(); // guide id → [programme]
  for (const m of xml.matchAll(/<programme\b([^>]*)>([\s\S]*?)<\/programme>/g)) {
    const end = xmltvSeconds(attr(m[1], 'stop'));
    if (!(end >= now)) continue;
    const start = xmltvSeconds(attr(m[1], 'start'));
    if (!(end > start)) continue;
    const title = text(m[2], 'title').slice(0, 200);
    if (!title) continue;
    const id = decode(attr(m[1], 'channel'));
    if (!progs.has(id)) progs.set(id, []);
    progs.get(id).push({ title, description: text(m[2], 'desc').slice(0, 600) || null, start, end });
  }

  // Guide channels with programmes, by name. Two channels with the same name in the same country are the same
  // channel from different sources – the one with the most programmes wins.
  const exact = new Map(), looser = new Map(); // key → guide id
  const better = (map, k, id) => { const cur = map.get(k); if (!cur || progs.get(id).length > progs.get(cur).length) map.set(k, id); };
  let guideChannels = 0;
  for (const m of xml.matchAll(/<channel\b([^>]*)>([\s\S]*?)<\/channel>/g)) {
    const id = decode(attr(m[1], 'id'));
    if (!progs.has(id)) continue;
    guideChannels++;
    for (const d of m[2].matchAll(/<display-name[^>]*>([^<]*)</g)) {
      const k = guideKey(d[1], countryOfId(id));
      if (!k) continue;
      better(exact, k, id);
      better(looser, loose(k), id);
    }
  }

  const byKey = new Map();
  const wanted = new Set([...names].map((n) => guideKey(n)).filter(Boolean));
  for (const k of wanted) {
    const id = exact.get(k) || looser.get(loose(k));
    if (id) byKey.set(k, progs.get(id).sort((a, b) => a.start - b.start));
  }
  const stats = { seconds: Math.round((Date.now() - t0) / 100) / 10, guideChannels, names: wanted.size, matched: byKey.size };
  return { byKey, stats };
}
