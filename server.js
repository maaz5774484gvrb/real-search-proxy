// Real Search — Dedicated Proxy Server
// No dependencies. Node.js 18+ only (uses global fetch).
// Jobs:
//   1) /api/search  — server-side search across EPorner + Pornhub + RedTube APIs, merged JSON
//   2) /api/thumb   — image proxy (thumbnails load even where the source CDN is blocked)
//   3) /proxy       — generic streaming forward-proxy (Range supported) for media/embed URLs
//                     restricted to an allowlist of the involved domains
//   4) /watch       — a minimal watch page that embeds the official player
//   5) /health      — liveness check
//
// Why: the user's ISP blocks the source sites. Everything the browser needs
// is fetched by THIS server (outside the blocked network) and piped back.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { URL } = require('url');

const PORT = process.env.PORT || 8080;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

// Hosts the /proxy endpoint is allowed to fetch from (suffix match).
// Override with ALLOW_HOSTS=example.com,other.com
const ALLOW_HOSTS = (process.env.ALLOW_HOSTS ||
  'eporner.com,redtube.com,rdtcdn.com,pornhub.com,phncdn.com,xvideos.com,xvideos-cdn.com,xnxx.com,xnxx-cdn.com,redgifs.com'
).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

function hostAllowed(hostname) {
  const h = String(hostname || '').toLowerCase();
  return ALLOW_HOSTS.some(d => h === d || h.endsWith('.' + d));
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function fetchViaCurl(url) {
  return new Promise((resolve, reject) => {
    // NOTE: no browser User-Agent here on purpose — from datacenter IPs,
    // XVideos/XNXX serve a stripped page to browser UAs, but the full page
    // (with stream URLs) to curl's default UA. Verified live in codespace.
    execFile('curl', ['-s', '-L', '--max-time', '25', url],
      { maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => err ? reject(err) : resolve(stdout));
  });
}

async function fetchText(url, extraHeaders = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, ...extraHeaders }, redirect: 'follow' });
  if (!r.ok) throw new Error('Upstream HTTP ' + r.status);
  return r.text();
}
async function fetchJson(url) {
  const t = await fetchText(url);
  return JSON.parse(t);
}

// ---------- Search sources (all verified live, no API key needed) ----------

async function searchEporner(q, page, order = 'top-weekly') {
  const u = `https://www.eporner.com/api/v2/video/search/?query=${encodeURIComponent(q)}&per_page=10&page=${page}&thumbsize=medium&order=${order}&gay=0&lq=1&format=json`;
  const d = await fetchJson(u);
  return {
    total: d.total_count || 0,
    results: (d.videos || []).map(v => ({
      source: 'EPorner', id: String(v.id), title: v.title,
      // pt.eporner.com mirror: opens without VPN on the user's network
      // (user-supplied; embed player verified served from that host).
      // EPorner stays embed-only: its file server refuses server-side
      // fetches (403), so playback is via the mirror embed in-browser.
      url: (v.url || '').replace('www.eporner.com', 'pt.eporner.com'),
      embedUrl: (v.embed || `https://www.eporner.com/embed/${v.id}/`).replace('www.eporner.com', 'pt.eporner.com'),
      duration: v.length_min || '', views: v.views || 0,
      rating: v.rate ? Math.round(parseFloat(v.rate) * 20) : null, // 5-star -> %
      thumb: v.default_thumb ? v.default_thumb.src : null,
    })),
  };
}

async function searchRedtube(q, page) {
  const u = `https://api.redtube.com/?data=redtube.Videos.searchVideos&search=${encodeURIComponent(q)}&output=json&page=${page}`;
  const d = await fetchJson(u);
  return {
    total: (d.videos || []).length,
    results: (d.videos || []).map(w => {
      const v = w.video || {};
      return {
        source: 'RedTube', id: String(v.video_id), title: v.title, url: v.url,
        embedUrl: v.embed_url || `https://embed.redtube.com/?id=${v.video_id}`,
        duration: v.duration || '', views: v.views || 0,
        rating: v.rating ? Math.round(parseFloat(v.rating)) : null,
        thumb: v.default_thumb || v.thumb || null,
      };
    }),
  };
}

async function searchPornhub(q, page) {
  const u = `https://www.pornhub.com/webmasters/search?id=1337&search=${encodeURIComponent(q)}&page=${page}`;
  const d = await fetchJson(u);
  return {
    total: (d.videos || []).length,
    results: (d.videos || []).map(v => ({
      source: 'Pornhub', id: String(v.video_id), title: v.title,
      // fr.pornhub.org mirror: opens without VPN on the user's network
      // (user-supplied, embed player verified served from that host).
      // No pagePath: Pornhub's CDN rejects its own signed MP4 links from
      // datacenter IPs (HTTP 410, verified live), so playback is via the
      // mirror embed, loaded by the user's own browser.
      url: (v.url || '').replace('www.pornhub.com', 'fr.pornhub.org'),
      embedUrl: `https://fr.pornhub.org/embed/${v.video_id}`,
      duration: v.duration || '', views: v.views || 0,
      rating: v.rating ? Math.round(parseFloat(v.rating)) : null,
      thumb: v.default_thumb || v.thumb || null,
    })),
  };
}

// XVideos has no API — its public search/new pages are parsed server-side.
// Its video pages contain direct MP4 stream URLs, which this server can
// proxy, so XVideos results can actually PLAY inside SANGOONED (no VPN).
function parseViews(t) {
  if (!t) return 0;
  const m = String(t).replace(',', '').match(/([\d.]+)\s*([MK])?/);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (m[2] === 'M') n *= 1e6; else if (m[2] === 'K') n *= 1e3;
  return Math.round(n);
}

async function searchXvideos(q, page) {
  const url = q
    ? `https://www.xvideos.com/?k=${encodeURIComponent(q)}&p=${page - 1}`
    : `https://www.xvideos.com/new/${page}`;
  const html = await fetchText(url);
  const re = /href="(\/video\.[a-z0-9]+\/[a-z0-9_]+)"[^>]*><img[^>]*data-src="([^"]+)"[\s\S]{0,700}?title="([^"]+)"[\s\S]{0,400}?<span class="duration">([^<]+)<\/span>/g;
  const results = [];
  let m;
  while ((m = re.exec(html)) && results.length < 24) {
    const vm = html.slice(m.index, m.index + 1600).match(/([\d.]+[MK]?)\s*<span class="sprfluous">\s*Views/);
    results.push({
      source: 'XVideos',
      id: m[1].split('/')[1].replace('video.', ''),
      title: m[3].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'"),
      url: 'https://www.xvideos.com' + m[1],
      embedUrl: null,
      pagePath: m[1],
      duration: m[4],
      views: parseViews(vm && vm[1]),
      rating: null,
      thumb: m[2],
    });
  }
  return { total: results.length, results };
}

// XNXX is XVideos' sister site — identical page structure, same trick works.
async function searchXnxx(q, page) {
  if (!q && page > 1) return { total: 0, results: [] };
  const url = q
    ? `https://www.xnxx.com/search/${encodeURIComponent(q)}/${page - 1}`
    : 'https://www.xnxx.com/';
  const html = await fetchText(url);
  const re = /href="(\/video-[a-z0-9]+\/[a-z0-9_.]+)"[^>]*><img[^>]*data-src="([^"]+)"[\s\S]{0,1000}?title="([^"]+)"/g;
  const results = [];
  let m;
  while ((m = re.exec(html)) && results.length < 24) {
    const seg = html.slice(m.index, m.index + 1800);
    const vm = seg.match(/([\d.]+[MK]?)\s*<span class="icon-f icf-eye">/);
    const dm = seg.match(/(\d+\s*min|\d+\s*sec|\d+:\d+)/);
    results.push({
      source: 'XNXX',
      id: m[1].split('/')[1].replace('video-', ''),
      title: m[3].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'"),
      url: 'https://www.xnxx.com' + m[1],
      embedUrl: null,
      pagePath: m[1],
      duration: dm ? dm[1] : '',
      views: parseViews(vm && vm[1]),
      rating: null,
      thumb: m[2],
    });
  }
  return { total: results.length, results };
}

// Extractors for direct MP4s from a fetched video page.
function extractSetVideo(h) {
  const m = h && (h.match(/setVideoUrlHigh\('([^']+)'\)/) || h.match(/setVideoUrlLow\('([^']+)'\)/));
  return m ? m[1] : null;
}
function extractPhn(h) {
  // Aylo network (Pornhub/RedTube): page embeds signed ev.phncdn.com MP4s.
  if (!h) return null;
  const links = [...h.matchAll(/https:\/\/ev\.phncdn\.com\/[^"'\\]+\.mp4\?[^"'\\]+/g)]
    .map(x => x[0].replace(/&amp;/g, '&'));
  if (!links.length) return null;
  const score = u => { const q = u.match(/(\d+)P_/); return q ? parseInt(q[1], 10) : 0; };
  links.sort((a, b) => Math.abs(score(a) - 720) - Math.abs(score(b) - 720));
  return links[0];
}

// Resolve a video page to its direct MP4 and hand off to /proxy.
// EPorner is intentionally absent: its file server refuses every
// server-side fetch (403 / authorization), so it stays embed-only.
async function handleStream(req, res, params) {
  const site = (params.get('site') || 'xvideos').toLowerCase();
  const p = params.get('path') || '';
  const conf = {
    xvideos: { host: 'https://www.xvideos.com', re: /^\/video\.[a-z0-9]+\/[a-z0-9_]+$/, extract: extractSetVideo },
    xnxx: { host: 'https://www.xnxx.com', re: /^\/video-[a-z0-9]+\/[a-z0-9_.]+$/, extract: extractSetVideo },
    pornhub: { host: 'https://www.pornhub.com', re: /^\/view_video\.php\?viewkey=[a-z0-9]+$/, extract: extractPhn },
    // RedTube intentionally absent: its /media/ URLs are session-bound and
    // refuse datacenter requests (tested: redirect-to-home, then timeout).
  }[site];
  if (!conf || !conf.re.test(p)) return sendJson(res, 400, { ok: false, error: 'Bad site/path' });
  const pageUrl = conf.host + p;
  let found = null;
  for (const getter of [fetchText, fetchViaCurl]) {
    const html = await getter(pageUrl).catch(() => '');
    found = conf.extract(html);
    if (found) break;
  }
  if (!found) return sendJson(res, 404, { ok: false, error: 'Stream not found on page' });
  res.writeHead(302, { Location: '/proxy?url=' + encodeURIComponent(found) });
  res.end();
}

// RedGIFs: their API token is bound to the requesting device/IP, so the
// token is requested and used by THIS server (stable IP), cached in memory.
let rgToken = null, rgTokenTime = 0;
async function redgifsToken(force = false) {
  if (!force && rgToken && Date.now() - rgTokenTime < 50 * 60 * 1000) return rgToken;
  const d = await fetchJson('https://api.redgifs.com/v2/auth/temporary');
  rgToken = d.token; rgTokenTime = Date.now();
  return rgToken;
}
async function searchRedgifs(q, page) {
  if (!q) return { total: 0, results: [] };
  const call = async () => {
    const t = await redgifsToken();
    const u = `https://api.redgifs.com/v2/gifs/search?search_text=${encodeURIComponent(q)}&order=trending&count=20&page=${page}`;
    const r = await fetch(u, { headers: { 'User-Agent': UA, 'Authorization': 'Bearer ' + t } });
    if (r.status === 401) { const e = new Error('RG401'); e.code = 'RG401'; throw e; }
    if (!r.ok) throw new Error('Upstream HTTP ' + r.status);
    return r.json();
  };
  let d;
  try { d = await call(); }
  catch (e) { if (e.code === 'RG401') { await redgifsToken(true); d = await call(); } else throw e; }
  return {
    total: d.total || 0,
    results: (d.gifs || []).map(g => ({
      source: 'RedGIFs', id: g.id,
      title: (g.tags && g.tags.length ? g.tags.slice(0, 4).join(' · ') : g.id),
      url: 'https://www.redgifs.com/watch/' + g.id,
      embedUrl: 'https://www.redgifs.com/ifr/' + g.id,
      file: (g.urls && (g.urls.hd || g.urls.sd)) || null,
      duration: g.duration || '', views: g.views || 0, rating: null,
      thumb: (g.urls && (g.urls.poster || g.urls.thumbnail)) || null,
    })),
  };
}

const SOURCES = { eporner: searchEporner, redtube: searchRedtube, pornhub: searchPornhub, xvideos: searchXvideos, xnxx: searchXnxx, redgifs: searchRedgifs };

// Latest videos for the home page (no query). EPorner supports order=latest
// with an empty query; RedTube returns newest with an empty search. Pornhub's
// API returns nothing for an empty search, so it is not part of the home feed.
async function handleLatest(req, res, params) {
  const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);
  const settled = await Promise.allSettled([searchEporner('', page, 'latest'), searchRedtube('', page), searchXvideos('', page), searchXnxx('', page)]);
  const failedSources = [];
  let total = 0; const buckets = [];
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') { total += s.value.total || 0; buckets.push(s.value.results); }
    else failedSources.push(['eporner', 'redtube', 'xvideos', 'xnxx'][i]);
  });
  const merged = [];
  for (let i = 0; ; i++) {
    let added = false;
    for (const b of buckets) if (b[i]) { merged.push(b[i]); added = true; }
    if (!added) break;
  }
  for (const r of merged) if (r.thumb) r.thumb = `/api/thumb?url=${encodeURIComponent(r.thumb)}`;
  sendJson(res, 200, { ok: true, mode: 'latest', page, totalCount: total, failedSources, count: merged.length, results: merged });
}

async function handleSearch(req, res, params) {
  const q = (params.get('q') || '').trim();
  if (!q) return sendJson(res, 400, { ok: false, error: 'Missing q' });
  const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);
  const site = (params.get('site') || 'all').toLowerCase();
  const names = site === 'all' ? Object.keys(SOURCES) : [site];
  const settled = await Promise.allSettled(names.map(n => SOURCES[n] ? SOURCES[n](q, page) : Promise.reject(new Error('Unknown site'))));
  const failedSources = [];
  let total = 0; const buckets = [];
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') { total += s.value.total || 0; buckets.push(s.value.results); }
    else failedSources.push(names[i]);
  });
  // Round-robin interleave so no single site dominates the first page.
  const merged = [];
  for (let i = 0; ; i++) {
    let added = false;
    for (const b of buckets) if (b[i]) { merged.push(b[i]); added = true; }
    if (!added) break;
  }
  // Rewrite thumbs to go through this proxy, so they load on blocked networks.
  const base = ''; // relative thumb URLs: correct behind any proxy (Codespaces, Render, etc.)
  for (const r of merged) if (r.thumb) r.thumb = `${base}/api/thumb?url=${encodeURIComponent(r.thumb)}`;
  sendJson(res, 200, { ok: true, query: q, page, totalCount: total, failedSources, count: merged.length, results: merged });
}

// ---------- Generic streaming proxy (Range supported) ----------

async function handleProxy(req, res, params) {
  const target = params.get('url');
  if (!target) return sendJson(res, 400, { ok: false, error: 'Missing url' });
  let u;
  try { u = new URL(target); } catch { return sendJson(res, 400, { ok: false, error: 'Bad url' }); }
  if (!/^https?:$/.test(u.protocol)) return sendJson(res, 400, { ok: false, error: 'Only http/https' });
  if (!hostAllowed(u.hostname)) return sendJson(res, 403, { ok: false, error: 'Host not in allowlist: ' + u.hostname });

  const headers = { 'User-Agent': UA, 'Referer': u.origin + '/', 'Accept': req.headers.accept || '*/*' };
  if (req.headers.range) headers['Range'] = req.headers.range;

  let upstream;
  try {
    upstream = await fetch(u.toString(), { headers, redirect: 'follow' });
  } catch (e) {
    return sendJson(res, 502, { ok: false, error: 'Upstream fetch failed: ' + e.message });
  }
  const out = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length, Content-Type' };
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
    const v = upstream.headers.get(h); if (v) out[h] = v;
  }
  res.writeHead(upstream.status, out);
  if (!upstream.body) return res.end();
  const reader = upstream.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) await new Promise(r => res.once('drain', r));
    }
  } catch { /* client went away */ }
  res.end();
}

// ---------- Watch page (official embed, in one place) ----------

function handleWatch(req, res, params) {
  const embed = params.get('embed') || '';
  const title = (params.get('title') || 'Watch').replace(/[<>&"]/g, '');
  let frame = '<p>No embed URL given.</p>';
  try {
    const u = new URL(embed);
    if (hostAllowed(u.hostname) || u.hostname.startsWith('embed.')) {
      frame = `<iframe src="${u.toString().replace(/"/g, '')}" width="100%" height="100%" frameborder="0" allowfullscreen scrolling="no" style="position:absolute;inset:0"></iframe>`;
    }
  } catch { /* fall through */ }
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;background:#000;color:#fff;font-family:system-ui}header{padding:10px 14px;font-size:15px}.wrap{position:relative;padding-top:56.25%}</style></head><body><header>${title}</header><div class="wrap">${frame}</div><p style="padding:10px 14px;color:#aaa;font-size:13px">Official embed player. If it stays blank, the source site is blocked on your network — search and thumbnails in the app are proxied, but this player is served by the source site itself.</p></body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

// ---------- Server ----------

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Range, Content-Type' });
    return res.end();
  }
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/health') return sendJson(res, 200, { ok: true, service: 'real-search-proxy' });
    if (u.pathname === '/api/search') return await handleSearch(req, res, u.searchParams);
    if (u.pathname === '/api/latest') return await handleLatest(req, res, u.searchParams);
    if (u.pathname === '/api/myip') { const info = await fetchJson('https://ipinfo.io/json'); return sendJson(res, 200, { ok: true, serverLocation: info }); }
    if (u.pathname === '/api/stream') return await handleStream(req, res, u.searchParams);
    if (u.pathname === '/api/thumb' || u.pathname === '/proxy') return await handleProxy(req, res, u.searchParams);
    if (u.pathname === '/watch') return handleWatch(req, res, u.searchParams);
    // Root: the full search site UI.
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('index.html missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } catch (e) {
    sendJson(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, () => console.log('real-search-proxy listening on ' + PORT));
