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
  'eporner.com,redtube.com,rdtcdn.com,pornhub.com,phncdn.com,xvideos.com,xvideos-cdn.com,xnxx.com,xnxx-cdn.com,redgifs.com,igooned.com'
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

async function searchEporner(q, page, order = 'top-weekly', categoryId = '') {
  const u = `https://www.eporner.com/api/v2/video/search/?query=${encodeURIComponent(q)}&per_page=${categoryId ? 30 : 10}&page=${page}&thumbsize=medium&order=${order}&gay=0&lq=1&format=json${categoryId ? `&category=${categoryId}` : ''}`;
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

async function searchPornhub(q, page, category = '', ordering = '') {
  const u = category
    ? `https://www.pornhub.com/webmasters/search?id=1337&search=&category=${encodeURIComponent(category)}&page=${page}`
    : `https://www.pornhub.com/webmasters/search?id=1337&search=${encodeURIComponent(q)}&page=${page}${ordering ? '&ordering=' + ordering : ''}`;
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

// Block parser for the XVideos-family listing pages (XVideos + XNXX share
// one platform). Splitting on the per-video block marker first and reading
// each block's own link / image / title is far more complete than one giant
// regex: markup variations no longer drop whole videos (12 -> ~28 a page).
function parseVideoBlocks(html, conf) {
  const results = [];
  const seen = new Set();
  const parts = String(html || '').split(/<div[^>]*id="video_/);
  for (let i = 1; i < parts.length && results.length < 30; i++) {
    const seg = parts[i].slice(0, 4000);
    const lm = seg.match(conf.linkRe);
    if (!lm) continue;
    const p = lm[1];
    const id = p.split('/')[1].replace(conf.idStrip, '');
    if (seen.has(id)) continue;
    const im = seg.match(/data-src="([^"]+)"/) || seg.match(/<img[^>]*src="([^"]+)"/);
    if (!im) continue;
    const tm = seg.match(/title="([^"]{3,})"/) || seg.match(/<p class="title"><a[^>]*>([^<]+)</);
    const dm = seg.match(/<span class="duration">([^<]+)<\/span>/) || seg.match(/(\d+\s*min|\d+:\d{2})/);
    const vm = seg.match(/([\d.]+[MK]?)\s*<span class="sprfluous">\s*Views/) || seg.match(/([\d.]+[MK]?)\s*<span class="icon-f icf-eye">/);
    seen.add(id);
    results.push({
      source: conf.source,
      id,
      title: (tm ? tm[1] : 'Video').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'"),
      url: conf.host + p,
      embedUrl: null,
      pagePath: p,
      duration: dm ? dm[1] : '',
      views: parseViews(vm && vm[1]),
      rating: null,
      thumb: im[1],
    });
  }
  return results;
}

async function searchXvideos(q, page) {
  const url = q
    ? `https://www.xvideos.com/?k=${encodeURIComponent(q)}&p=${page - 1}`
    : `https://www.xvideos.com/new/${page}`;
  const conf = { source: 'XVideos', host: 'https://www.xvideos.com', linkRe: /href="(\/video\.[a-z0-9]+\/[a-z0-9_]+)"/, idStrip: 'video.' };
  let results = parseVideoBlocks(await fetchText(url).catch(() => ''), conf);
  if (!results.length) results = parseVideoBlocks(await fetchViaCurl(url).catch(() => ''), conf);
  return { total: results.length, results };
}

// XNXX is XVideos' sister site — identical page structure, same trick works.
async function searchXnxx(q, page) {
  if (!q && page > 1) return { total: 0, results: [] };
  const url = q
    ? `https://www.xnxx.com/search/${encodeURIComponent(q)}/${page - 1}`
    : 'https://www.xnxx.com/';
  const conf = { source: 'XNXX', host: 'https://www.xnxx.com', linkRe: /href="(\/video-[a-z0-9]+\/[a-z0-9_.]+)"/, idStrip: 'video-' };
  let results = parseVideoBlocks(await fetchText(url).catch(() => ''), conf);
  if (!results.length) results = parseVideoBlocks(await fetchViaCurl(url).catch(() => ''), conf);
  return { total: results.length, results };
}

// Extractors for direct MP4s from a fetched video page.
function extractSetVideo(h) {
  const m = h && (h.match(/setVideoUrlHigh\('([^']+)'\)/) || h.match(/setVideoUrlLow\('([^']+)'\)/));
  return m ? m[1] : null;
}
function extractHls(h) {
  const m = h && h.match(/setVideoHLS\('([^']+)'\)/);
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

// HLS playback for XVideos/XNXX: their direct MP4s cap at 360p, but each
// video also carries an HLS master playlist (setVideoHLS) with 480p / 720p
// renditions. Resolve it here and serve it rewritten via /api/plist so the
// variants and segments stream from THIS server too.
async function handleHls(req, res, params) {
  const site = (params.get('site') || 'xvideos').toLowerCase();
  const p = params.get('path') || '';
  const conf = {
    xvideos: { host: 'https://www.xvideos.com', re: /^\/video\.[a-z0-9]+\/[a-z0-9_]+$/, strip: 'video.' },
    xnxx: { host: 'https://www.xnxx.com', re: /^\/video-[a-z0-9]+\/[a-z0-9_.]+$/, strip: 'video-' },
  }[site];
  if (!conf || !conf.re.test(p)) return sendJson(res, 400, { ok: false, error: 'Bad site/path' });
  const id = p.split('/')[1].replace(conf.strip, '');
  const candidates = [conf.host + p, conf.host + '/embedframe/' + id];
  let hls = null;
  for (const url of candidates) {
    for (const getter of [fetchText, fetchViaCurl]) {
      hls = extractHls(await getter(url).catch(() => ''));
      if (hls) break;
    }
    if (hls) break;
  }
  if (!hls) return sendJson(res, 404, { ok: false, error: 'HLS not found on page' });
  res.writeHead(302, { Location: '/api/plist?u=' + encodeURIComponent(hls) });
  res.end();
}

// Fetch an m3u8 and rewrite every URI in it to come back through this
// server: nested playlists via /api/plist, media segments via /proxy.
async function handlePlist(req, res, params) {
  let target;
  try { target = new URL(params.get('u') || ''); } catch { return sendJson(res, 400, { ok: false, error: 'Bad url' }); }
  if (!hostAllowed(target.hostname) || !target.pathname.endsWith('.m3u8')) return sendJson(res, 403, { ok: false, error: 'Host not allowed' });
  let text = await fetchText(target.href).catch(() => '');
  if (!text || !text.includes('#EXTM3U')) text = await fetchViaCurl(target.href).catch(() => '');
  if (!text || !text.includes('#EXTM3U')) return sendJson(res, 502, { ok: false, error: 'Playlist fetch failed' });
  const wrap = abs => {
    const a = new URL(abs, target.href).href;
    return a.split('?')[0].endsWith('.m3u8') ? '/api/plist?u=' + encodeURIComponent(a) : '/proxy?url=' + encodeURIComponent(a);
  };
  const out = text.split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/, (m, g) => 'URI="' + wrap(g) + '"');
    return wrap(t);
  }).join('\n');
  res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' });
  res.end(out);
}

// hls.js is fetched once from a CDN by the server itself and cached, so
// the page never depends on the visitor's network reaching a CDN.
let hlsJsCache = null;
async function handleHlsJs(req, res) {
  if (!hlsJsCache) {
    for (const cdn of ['https://cdn.jsdelivr.net/npm/hls.js@1.5.13/dist/hls.min.js', 'https://unpkg.com/hls.js@1.5.13/dist/hls.min.js']) {
      try {
        const r = await fetch(cdn);
        if (r.ok) { hlsJsCache = Buffer.from(await r.arrayBuffer()); break; }
      } catch {}
    }
  }
  // Only a successful fetch is cached; the stub is re-tried next time.
  res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'public, max-age=86400' });
  res.end(hlsJsCache || Buffer.from('window.Hls=undefined;'));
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


// iGOONED: aggregates Reddit goon-community pics/videos. Reddit itself
// blocks server requests (403, re-verified 2026-12-22); this mirror is
// reachable and its media is direct MP4/WebP on cdn.igooned.com.
function decodeEnt(s){return String(s||'').replace(/&#0?39;/g,"'").replace(/&quot;/g,'"').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>');}
function parseIgooned(html){
  const out=[]; const seen=new Set();
  const re=/<a class="post-thumbnail[^"]*"[^>]*href="([^"]+)"([^>]*)>([\s\S]*?)<\/a>/g;
  let m;
  while((m=re.exec(html)) && out.length<24){
    const href=m[1], attrs=m[2], inner=m[3];
    if(seen.has(href)) continue; seen.add(href);
    const dv=attrs.match(/data-video="([^"]+)"/);
    const img=inner.match(/src="([^"]+)"/);
    const alt=inner.match(/alt="([^"]*)"/);
    const thumb=img?img[1]:null;
    const isPic=!dv;
    out.push({source:'iGOONED', id:href, title:decodeEnt(alt?alt[1]:'').trim()||'Goon post',
      url:href, embedUrl:null, file:dv?dv[1]:null,
      image:isPic&&thumb?thumb.replace(/-thumbnail(-icon)?\./,'.'):null,
      kind:isPic?'pic':'video', duration:'', views:0, rating:null, thumb});
  }
  return out;
}
async function fetchIgooned(url){
  // Some hosts (Codespace) get a bot-check page via fetch; curl's default
  // UA passes, same trick as XVideos/XNXX.
  let html=await fetchText(url).catch(()=>'');
  if(!html.includes('post-thumbnail')) html=await fetchViaCurl(url).catch(()=>'');
  if(!html.includes('post-thumbnail')) throw new Error('iGOONED blocked');
  return html;
}
// Some hosts' IPs are blocked by iGOONED entirely (Codespace, verified
// 2026-12-22: fetch and curl both fail). Those fall back to our own
// Cloudflare copy, which iGOONED answers fine.
async function igoonedViaPages(path){
  // Cloudflare copy first; its iGOONED fetch depends on the colo the
  // request lands in, so fall through to the Railway copy when empty.
  let d=await fetchJson('https://sangooned.pages.dev'+path).catch(()=>null);
  if(!d || !(d.results||[]).length){
    d=await fetchJson('https://real-search-proxy-production.up.railway.app'+path).catch(()=>d);
  }
  const results=(d && d.results) || [];
  for(const r of results){
    if(r.thumb && r.thumb.startsWith('/api/thumb?url=')){
      try{ r.thumb=decodeURIComponent(r.thumb.slice('/api/thumb?url='.length)); }catch(e){}
    }
  }
  return results;
}
async function searchIgooned(q,page){
  const url=q?`https://igooned.com/?s=${encodeURIComponent(q)}&paged=${page}`
             :(page>1?`https://igooned.com/page/${page}/`:'https://igooned.com/');
  try{
    const html=await fetchIgooned(url);
    return {total:0, results:parseIgooned(html)};
  }catch(e){
    const results=q
      ? await igoonedViaPages(`/api/search?site=igooned&q=${encodeURIComponent(q)}&page=${page}`)
      : (await igoonedViaPages(`/api/goonfeed?page=${page}`)).filter(r=>r.kind!=='pic');
    return {total:0, results};
  }
}
async function igoonedPics(page){
  const url=page>1?`https://igooned.com/picture/page/${page}/`:'https://igooned.com/picture/';
  try{
    const html=await fetchIgooned(url);
    return parseIgooned(html);
  }catch(e){
    return (await igoonedViaPages(`/api/goonfeed?page=${page}`)).filter(r=>r.kind==='pic');
  }
}

const SOURCES = { eporner: searchEporner, pornhub: searchPornhub, xvideos: searchXvideos, xnxx: searchXnxx, redgifs: searchRedgifs, igooned: searchIgooned };

// Latest videos for the home page (no query). EPorner supports order=latest
// with an empty query; RedTube returns newest with an empty search. Pornhub's
// API returns nothing for an empty search, so it is not part of the home feed.
async function handleLatest(req, res, params) {
  const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);
  const settled = await Promise.allSettled([searchEporner('', page, 'latest'), searchXvideos('', page), searchXnxx('', page), searchIgooned('', page).then(r => ({ total: 0, results: r.results.slice(0, 10) }))]);
  const failedSources = [];
  let total = 0; const buckets = [];
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') { total += s.value.total || 0; buckets.push(s.value.results); }
    else failedSources.push(['eporner', 'xvideos', 'xnxx', 'igooned'][i]);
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

async function handleGoonFeed(req, res, params) {
  const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);
  const settled = await Promise.allSettled([searchIgooned('', page), igoonedPics(page)]);
  const failedSources = []; const buckets = [];
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') buckets.push(i === 0 ? s.value.results : s.value);
    else failedSources.push('igooned');
  });
  const merged = [];
  for (let i = 0; ; i++) {
    let added = false;
    for (const b of buckets) if (b[i]) { merged.push(b[i]); added = true; }
    if (!added) break;
  }
  for (const r of merged) if (r.thumb) r.thumb = `/api/thumb?url=${encodeURIComponent(r.thumb)}`;
  sendJson(res, 200, { ok: true, mode: 'goonfeed', page, totalCount: merged.length, failedSources, count: merged.length, results: merged });
}

async function handleTrending(req, res, params) {
  const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);
  const settled = await Promise.allSettled([searchEporner('', page, 'top-weekly'), searchPornhub('', page, '', 'mostviewed'), searchXvideos('', page)]);
  const failedSources = [];
  let total = 0; const buckets = [];
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') { total += s.value.total || 0; buckets.push(s.value.results); }
    else failedSources.push(['eporner', 'pornhub', 'xvideos'][i]);
  });
  const merged = [];
  for (let i = 0; ; i++) {
    let added = false;
    for (const b of buckets) if (b[i]) { merged.push(b[i]); added = true; }
    if (!added) break;
  }
  for (const r of merged) if (r.thumb) r.thumb = `/api/thumb?url=${encodeURIComponent(r.thumb)}`;
  sendJson(res, 200, { ok: true, mode: 'trending', page, totalCount: total, failedSources, count: merged.length, results: merged });
}

// ---------- Categories ----------
// Lists are cached for an hour. XNXX shares XVideos' platform + category
// ids (verified: /c/<slug> works identically there); XNXX's own /categories
// page renders client-side, so its list is read from XVideos too.
// Built-in fallback category lists (captured live 2026-12-10): some hosts
// cannot fetch the upstream list pages, but category browsing itself
// works there — so a short list is better than an empty panel.
const FALLBACK_CATS = {"xvideos":[{"key":"AI-239","name":"AI"},{"key":"Amateur-65","name":"Amateur"},{"key":"Anal-12","name":"Anal"},{"key":"Arab-159","name":"Arab"},{"key":"Asian_Woman-32","name":"Asian"},{"key":"ASMR-229","name":"ASMR"},{"key":"Ass-14","name":"Ass"},{"key":"bbw-51","name":"BBW"},{"key":"Bi_Sexual-62","name":"Bi"},{"key":"Big_Ass-24","name":"Big Ass"},{"key":"Big_Cock-34","name":"Big Cock"},{"key":"Big_Tits-23","name":"Big Tits"},{"key":"Black_Woman-30","name":"Black"},{"key":"Blonde-20","name":"Blonde"},{"key":"Blowjob-15","name":"Blowjob"},{"key":"Brunette-25","name":"Brunette"},{"key":"Cam_Porn-58","name":"Cam Porn"},{"key":"Creampie-40","name":"Creampie"},{"key":"Cuckold-237","name":"Cuckold/Hotwife"},{"key":"Cumshot-18","name":"Cumshot"},{"key":"Femdom-235","name":"Femdom"},{"key":"Fisting-165","name":"Fisting"},{"key":"Fucked_Up_Family-81","name":"Fucked Up Family"},{"key":"Gangbang-69","name":"Gangbang"},{"key":"Gapes-167","name":"Gapes"},{"key":"Indian-89","name":"Indian"},{"key":"Interracial-27","name":"Interracial"},{"key":"Latina-16","name":"Latina"},{"key":"Lesbian-26","name":"Lesbian"},{"key":"Lingerie-83","name":"Lingerie"},{"key":"Mature-38","name":"Mature"},{"key":"Milf-19","name":"Milf"},{"key":"Oiled-22","name":"Oiled"},{"key":"Redhead-31","name":"Redhead"},{"key":"Solo_and_Masturbation-33","name":"Solo"},{"key":"Squirting-56","name":"Squirting"},{"key":"Stockings-28","name":"Stockings"},{"key":"Teen-13","name":"Teen"}],"pornhub":[{"key":"18-25","name":"18-25"},{"key":"180-1","name":"180-1"},{"key":"2d","name":"2d"},{"key":"360-1","name":"360-1"},{"key":"3d","name":"3d"},{"key":"60fps-1","name":"60fps-1"},{"key":"ai","name":"ai"},{"key":"ai-gay","name":"ai-gay"},{"key":"ai-straight","name":"ai-straight"},{"key":"amateur","name":"amateur"},{"key":"amateur-gay","name":"amateur-gay"},{"key":"amateur-lesbian","name":"amateur-lesbian"},{"key":"anal","name":"anal"},{"key":"anal-lesbian","name":"anal-lesbian"},{"key":"anal-gay","name":"anal-gay"},{"key":"arab","name":"arab"},{"key":"arab-lesbian","name":"arab-lesbian"},{"key":"asian","name":"asian"},{"key":"asian-gay","name":"asian-gay"},{"key":"asian-lesbian","name":"asian-lesbian"},{"key":"babe","name":"babe"},{"key":"babysitter-18","name":"babysitter-18"},{"key":"bareback-gay","name":"bareback-gay"},{"key":"bbw","name":"bbw"},{"key":"bbw-lesbian","name":"bbw-lesbian"},{"key":"bear-gay","name":"bear-gay"},{"key":"behind-the-scenes","name":"behind-the-scenes"},{"key":"big-ass","name":"big-ass"},{"key":"big-ass-lesbian","name":"big-ass-lesbian"},{"key":"big-dick","name":"big-dick"},{"key":"big-dick-gay","name":"big-dick-gay"},{"key":"big-tits","name":"big-tits"},{"key":"big-tits-lesbian","name":"big-tits-lesbian"},{"key":"bisexual-male","name":"bisexual-male"},{"key":"black-gay","name":"black-gay"},{"key":"black","name":"black"},{"key":"blonde","name":"blonde"},{"key":"blonde-lesbian","name":"blonde-lesbian"},{"key":"blowjob","name":"blowjob"},{"key":"blowjob-gay","name":"blowjob-gay"},{"key":"bondage","name":"bondage"},{"key":"brazilian","name":"brazilian"},{"key":"brazilian-lesbian","name":"brazilian-lesbian"},{"key":"british","name":"british"},{"key":"brunette","name":"brunette"},{"key":"bukkake","name":"bukkake"},{"key":"butch-lesbian","name":"butch-lesbian"},{"key":"cartoon","name":"cartoon"},{"key":"cartoon-gay","name":"cartoon-gay"},{"key":"cartoon-lesbian","name":"cartoon-lesbian"},{"key":"cartoon-uncensored-lesbian","name":"cartoon-uncensored-lesbian"},{"key":"casting","name":"casting"},{"key":"casting-gay","name":"casting-gay"},{"key":"celebrity","name":"celebrity"},{"key":"celebrity-lesbian","name":"celebrity-lesbian"},{"key":"chubby-gay","name":"chubby-gay"},{"key":"closed-captions","name":"closed-captions"},{"key":"closed-captions-gay","name":"closed-captions-gay"},{"key":"college-18","name":"college-18"},{"key":"college-18-1","name":"college-18-1"},{"key":"compilation","name":"compilation"},{"key":"compilation-gay","name":"compilation-gay"},{"key":"cosplay","name":"cosplay"},{"key":"cosplay-lesbian","name":"cosplay-lesbian"},{"key":"creampie","name":"creampie"},{"key":"creampie-gay","name":"creampie-gay"},{"key":"cuckold","name":"cuckold"},{"key":"cumshot","name":"cumshot"},{"key":"cumshot-gay","name":"cumshot-gay"},{"key":"cunnilingus-lesbian","name":"cunnilingus-lesbian"},{"key":"czech","name":"czech"},{"key":"daddy-gay","name":"daddy-gay"},{"key":"deepthroat","name":"deepthroat"},{"key":"described-video","name":"described-video"},{"key":"dom-sub-lesbian","name":"dom-sub-lesbian"},{"key":"double-penetration","name":"double-penetration"},{"key":"ebony","name":"ebony"},{"key":"ebony-lesbian","name":"ebony-lesbian"},{"key":"euro-gay","name":"euro-gay"},{"key":"euro","name":"euro"},{"key":"exclusive","name":"exclusive"},{"key":"face-sitting-lesbian","name":"face-sitting-lesbian"},{"key":"feet","name":"feet"},{"key":"feet-gay","name":"feet-gay"},{"key":"feet-lesbian","name":"feet-lesbian"},{"key":"female-orgasm","name":"female-orgasm"},{"key":"femme-lesbian","name":"femme-lesbian"},{"key":"fetish","name":"fetish"},{"key":"fetish-gay","name":"fetish-gay"},{"key":"fetish-lesbian","name":"fetish-lesbian"},{"key":"ffm","name":"ffm"},{"key":"fingering","name":"fingering"},{"key":"fingering-lesbian","name":"fingering-lesbian"},{"key":"first-time-lesbian","name":"first-time-lesbian"},{"key":"fisting","name":"fisting"},{"key":"fisting-lesbian","name":"fisting-lesbian"},{"key":"fisting-gay","name":"fisting-gay"},{"key":"fmm","name":"fmm"},{"key":"french","name":"french"},{"key":"funny","name":"funny"},{"key":"futanari-lesbian","name":"futanari-lesbian"},{"key":"gaming","name":"gaming"},{"key":"gaming-gay","name":"gaming-gay"},{"key":"gaming-lesbian","name":"gaming-lesbian"},{"key":"gangbang","name":"gangbang"},{"key":"gay","name":"gay"},{"key":"german","name":"german"},{"key":"girlfriend-experience-lesbian","name":"girlfriend-experience-lesbian"},{"key":"golden-shower","name":"golden-shower"},{"key":"group-gay","name":"group-gay"},{"key":"group-sex-lesbian","name":"group-sex-lesbian"},{"key":"hairy-pussy-lesbian","name":"hairy-pussy-lesbian"},{"key":"handjob","name":"handjob"},{"key":"handjob-gay","name":"handjob-gay"},{"key":"hardcore","name":"hardcore"},{"key":"hd-porn","name":"hd-porn"},{"key":"hd-porn-gay","name":"hd-porn-gay"},{"key":"hentai","name":"hentai"},{"key":"hentai-lesbian","name":"hentai-lesbian"},{"key":"hentai-uncensored-lesbian","name":"hentai-uncensored-lesbian"}],"eporner":[{"key":"0","name":"Teen"},{"key":"1","name":"Amateur"},{"key":"2","name":"Double Penetration"},{"key":"3","name":"Anal"},{"key":"4","name":"Cumshot"},{"key":"5","name":"Hardcore"},{"key":"6","name":"Lesbian"},{"key":"7","name":"Big Dick"},{"key":"8","name":"Blowjob"},{"key":"9","name":"Threesome"},{"key":"10","name":"Ebony"},{"key":"11","name":"Asian"},{"key":"12","name":"Homemade"},{"key":"13","name":"Older Men"},{"key":"14","name":"Gay"},{"key":"15","name":"Public"},{"key":"16","name":"Outdoor"},{"key":"17","name":"Mature"},{"key":"18","name":"Fat"},{"key":"19","name":"Students"},{"key":"20","name":"Housewives"},{"key":"21","name":"Handjob"},{"key":"23","name":"Office"},{"key":"24","name":"Trans"},{"key":"25","name":"Big Tits"},{"key":"26","name":"Group Sex"},{"key":"27","name":"Uniform"},{"key":"28","name":"Masturbation"},{"key":"29","name":"BDSM"},{"key":"30","name":"Toys"},{"key":"31","name":"ASMR"},{"key":"32","name":"Swinger"},{"key":"33","name":"POV"},{"key":"35","name":"Hotel"},{"key":"36","name":"Lingerie"},{"key":"37","name":"Blonde"},{"key":"38","name":"Brunette"},{"key":"39","name":"Redhead"},{"key":"40","name":"Footjob"},{"key":"41","name":"Nurses"},{"key":"42","name":"Hentai"},{"key":"43","name":"HD Porn 1080p"},{"key":"44","name":"Big Ass"},{"key":"45","name":"Bondage"},{"key":"46","name":"Bisexual"},{"key":"47","name":"Creampie"},{"key":"48","name":"Interracial"},{"key":"49","name":"Massage"},{"key":"50","name":"Small Tits"},{"key":"51","name":"Squirt"},{"key":"52","name":"Japanese"},{"key":"53","name":"MILF"},{"key":"54","name":"Latina"},{"key":"55","name":"Bukkake"},{"key":"56","name":"Fisting"},{"key":"57","name":"Vintage"},{"key":"58","name":"Orgy"},{"key":"59","name":"Indian"},{"key":"60","name":"Fetish"},{"key":"61","name":"Striptease"},{"key":"62","name":"Webcam"},{"key":"63","name":"BBW"},{"key":"64","name":"For Women"},{"key":"65","name":"Petite"},{"key":"66","name":"Pornstar"},{"key":"67","name":"60 FPS"},{"key":"68","name":"Uncategorized"},{"key":"69","name":"HQ Porn"},{"key":"70","name":"HD Sex"},{"key":"71","name":"4K Ultra HD"},{"key":"72","name":"VR Porn"},{"key":"73","name":"AI"},{"key":"74","name":"Casting"},{"key":"75","name":"Compilation"},{"key":"76","name":"Cosplay"},{"key":"77","name":"Cuckold"},{"key":"78","name":"Gloryhole"},{"key":"79","name":"Hotwife"},{"key":"80","name":"Indonesia"},{"key":"81","name":"PAWG"},{"key":"82","name":"Pinay"},{"key":"83","name":"Pregnant"},{"key":"84","name":"Stepmom"},{"key":"85","name":"Stepsister"}]};
let catCache = {};
async function fetchCategories(site) {
  const hit = catCache[site];
  if (hit && Date.now() - hit.at < 3600e3) return hit.list;
  let list = [];
  if (site === 'xvideos' || site === 'xnxx') {
    let html = await fetchText('https://www.xvideos.com/categories').catch(() => '');
    if (!html || !html.includes('/c/')) html = await fetchViaCurl('https://www.xvideos.com/categories').catch(() => '');
    const seen = new Set();
    for (const m of String(html).matchAll(/href="\/c\/([A-Za-z0-9_-]+)"[^>]*>([^<]{2,40})</g)) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      list.push({ key: m[1], name: m[2].trim() });
    }
  } else if (site === 'pornhub') {
    const d = await fetchJson('https://www.pornhub.com/webmasters/categories').catch(() => null);
    list = ((d && d.categories) || []).map(c => ({ key: String(c.category), name: String(c.category) })).slice(0, 120);
  } else if (site === 'eporner') {
    const d = await fetchJson('https://www.eporner.com/api/v2/categories/?format=json').catch(() => null);
    list = ((d && d.categories) || []).map(c => ({ key: String(c.id), name: String(c.name) }));
  }
  if (list.length < 5) list = FALLBACK_CATS[site] || (site === "xnxx" ? FALLBACK_CATS.xvideos : list);
  catCache[site] = { at: Date.now(), list };
  return list;
}

const CATEGORY_SITES = ['xvideos', 'xnxx', 'pornhub', 'eporner'];

// All sources' categories merged into ONE list (deduped by name); each
// entry keeps its per-site keys so a click can pull that category's
// videos from every site that has it.
async function fetchAllCategories() {
  const lists = await Promise.all(CATEGORY_SITES.map(s => fetchCategories(s).catch(() => [])));
  const byName = new Map();
  CATEGORY_SITES.forEach((site, i) => {
    for (const c of lists[i] || []) {
      const norm = String(c.name || '').trim().toLowerCase();
      if (!norm) continue;
      if (!byName.has(norm)) byName.set(norm, { name: c.name, variants: [] });
      byName.get(norm).variants.push({ site, key: c.key });
    }
  });
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function handleCategories(req, res, params) {
  const site = (params.get('site') || 'all').toLowerCase();
  if (site === 'all') return sendJson(res, 200, { ok: true, site, categories: await fetchAllCategories() });
  if (!CATEGORY_SITES.includes(site)) return sendJson(res, 400, { ok: false, error: 'No categories for this site' });
  const categories = await fetchCategories(site);
  return sendJson(res, 200, { ok: true, site, categories });
}

async function handleCategoryBrowse(req, res, params) {
  const site = (params.get('site') || 'xvideos').toLowerCase();
  const cat = params.get('cat') || '';
  const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);
  if (!CATEGORY_SITES.includes(site)) return sendJson(res, 400, { ok: false, error: 'No categories for this site' });
  try {
    let out;
    if (site === 'xvideos' || site === 'xnxx') {
      if (!/^[A-Za-z0-9_-]+$/.test(cat)) return sendJson(res, 400, { ok: false, error: 'Bad category' });
      const host = site === 'xvideos' ? 'https://www.xvideos.com' : 'https://www.xnxx.com';
      const url = page <= 1 ? `${host}/c/${cat}` : `${host}/c/${cat}/${page - 1}`;
      const conf = site === 'xvideos'
        ? { source: 'XVideos', host, linkRe: /href="(\/video\.[a-z0-9]+\/[a-z0-9_]+)"/, idStrip: 'video.' }
        : { source: 'XNXX', host, linkRe: /href="(\/video-[a-z0-9]+\/[a-z0-9_.]+)"/, idStrip: 'video-' };
      let results = parseVideoBlocks(await fetchText(url).catch(() => ''), conf);
      if (!results.length) results = parseVideoBlocks(await fetchViaCurl(url).catch(() => ''), conf);
      out = { total: results.length, results };
    } else if (site === 'pornhub') {
      out = await searchPornhub('', page, cat);
    } else {
      if (!/^\d+$/.test(cat)) return sendJson(res, 400, { ok: false, error: 'Bad category' });
      out = await searchEporner('', page, 'latest', cat);
    }
    for (const r of out.results) if (r.thumb) r.thumb = `/api/thumb?url=${encodeURIComponent(r.thumb)}`;
    return sendJson(res, 200, { ok: true, mode: 'category', site, cat, page, totalCount: out.total, count: out.results.length, failedSources: [], results: out.results });
  } catch (e) {
    return sendJson(res, 200, { ok: true, mode: 'category', site, cat, page, totalCount: 0, count: 0, failedSources: [site], results: [] });
  }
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
    // iGOONED's CDN 403s some hosts' IPs for MP4s (Codespace, verified
    // 2026-12-22); stream those through the Railway copy instead.
    if (upstream.status === 403 && u.hostname.endsWith('igooned.com') && !params.get('via')) {
      const via = 'https://real-search-proxy-production.up.railway.app/proxy?via=1&url=' + encodeURIComponent(target);
      const retry = await fetch(via, { headers: req.headers.range ? { Range: req.headers.range } : {}, redirect: 'follow' }).catch(() => null);
      if (retry && retry.status < 400) upstream = retry;
    }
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

// ---------- Owner stats: forward anonymous events to the Cloudflare dashboard ----------
// (visits / searches / plays + visitor city/country; one history for all hosts)
const TRACK_URL = 'https://sangooned.pages.dev/api/track';
function clientIp(req) {
  const x = req.headers['x-forwarded-for'];
  if (x) return String(x).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || '';
}
function trackEvent(req, evt) {
  try {
    fetch(TRACK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...evt, ip: clientIp(req), host: req.headers.host || '' }) }).catch(() => {});
  } catch (e) { /* stats must never break the site */ }
}
function handleTrackBeacon(req, res) {
  let body = '';
  req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
  req.on('end', () => {
    try {
      const b = JSON.parse(body || '{}');
      if (['visit', 'search', 'play'].includes(b.type)) trackEvent(req, {
        type: b.type, uid: String(b.uid || '').slice(0, 20), owner: b.owner ? 1 : undefined,
        ua: String(b.ua || '').slice(0, 140),
        q: String(b.q || '').slice(0, 80), source: String(b.source || '').slice(0, 30),
        title: String(b.title || '').slice(0, 120) });
    } catch (e) { /* ignore */ }
    sendJson(res, 200, { ok: true });
  });
}

// Background wallpaper video (wallpaper.mp4 next to server.js), Range-aware.
function handleWallpaper(req, res) {
  const file = path.join(__dirname, 'wallpaper.mp4');
  fs.stat(file, (err, st) => {
    if (err) { res.writeHead(404); return res.end('no wallpaper'); }
    const range = req.headers.range;
    const m = range && /bytes=(\d+)-(\d*)/.exec(range);
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] ? Math.min(parseInt(m[2], 10), st.size - 1) : st.size - 1;
      res.writeHead(206, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1,
        'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
      'Content-Length': st.size, 'Cache-Control': 'public, max-age=86400' });
    fs.createReadStream(file).pipe(res);
  });
}

const MANIFEST_JSON = '{\n  "name": "SANGOONED",\n  "short_name": "SANGOONED",\n  "start_url": "/",\n  "scope": "/",\n  "display": "standalone",\n  "background_color": "#0a0a0e",\n  "theme_color": "#0a0a0e",\n  "icons": [\n    { "src": "/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },\n    { "src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" }\n  ]\n}';
const SW_JS = "self.addEventListener('install', e => self.skipWaiting());\nself.addEventListener('activate', e => e.waitUntil(clients.claim()));\nself.addEventListener('fetch', e => { e.respondWith(fetch(e.request)); });\n";

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Range, Content-Type' });
    return res.end();
  }
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/health') return sendJson(res, 200, { ok: true, service: 'real-search-proxy' });
    if (u.pathname === '/api/search') return await handleSearch(req, res, u.searchParams);
    if (u.pathname === '/api/categories') return await handleCategories(req, res, u.searchParams);
    if (u.pathname === '/api/category') return await handleCategoryBrowse(req, res, u.searchParams);
    if (u.pathname === '/api/latest') return await handleLatest(req, res, u.searchParams);
    if (u.pathname === '/api/trending') return await handleTrending(req, res, u.searchParams);
    if (u.pathname === '/api/goonfeed') return await handleGoonFeed(req, res, u.searchParams);
    if (u.pathname === '/api/myip') { const info = await fetchJson('https://ipinfo.io/json'); return sendJson(res, 200, { ok: true, serverLocation: info }); }
    if (u.pathname === '/api/stream') return await handleStream(req, res, u.searchParams);
    if (u.pathname === '/api/hls') return await handleHls(req, res, u.searchParams);
    if (u.pathname === '/api/plist') return await handlePlist(req, res, u.searchParams);
    if (u.pathname === '/hls.min.js') return await handleHlsJs(req, res);
    if (u.pathname === '/wallpaper.mp4') return handleWallpaper(req, res);
    if (u.pathname === '/manifest.webmanifest') { res.writeHead(200, { 'Content-Type': 'application/manifest+json' }); return res.end(MANIFEST_JSON); }
    if (u.pathname === '/sw.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); return res.end(SW_JS); }
    if (u.pathname === '/icon-192.png' || u.pathname === '/icon-512.png') {
      const f = path.join(__dirname, u.pathname.slice(1));
      return fs.readFile(f, (err, buf) => { if (err) { res.writeHead(404); return res.end('no icon'); }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }); res.end(buf); });
    }
    if (u.pathname === '/api/track' && req.method === 'POST') return handleTrackBeacon(req, res);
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
