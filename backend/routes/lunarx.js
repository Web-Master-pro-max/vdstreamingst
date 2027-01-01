const express = require('express');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const router = express.Router();
const lunarx = require('../services/lunarx');
const { encryptStreamToken, decryptStreamToken } = require('../services/StreamSecurity');
const discordNotifier = require('../services/discordNotifier');

// Short-lived registry for Master M3U8 URLs so child playlists with 120s upstream JWTs can self-refresh seamlessly
const masterRegistry = new Map();
const MASTER_TTL_MS = 6 * 60 * 60 * 1000;

function registerMasterPlaylist(url, referer, origin, isDub) {
  const now = Date.now();
  if (masterRegistry.size >= 2000) {
    for (const [k, v] of masterRegistry.entries()) {
      if (now - v.ts > MASTER_TTL_MS || masterRegistry.size >= 1800) {
        masterRegistry.delete(k);
      } else {
        break;
      }
    }
  }
  const mid = crypto.randomBytes(8).toString('hex');
  masterRegistry.set(mid, { url, r: referer, o: origin, d: isDub ? 1 : 0, ts: now });
  return mid;
}

// 1. Get Trending & Seasonal Anime (Posters, Banners, Media Info)
router.get('/trending', async (req, res) => {
  try {
    const data = await lunarx.getTrending();
    res.json(data);
  } catch (err) {
    console.error('LunarX /trending error:', err);
    res.status(500).json({ error: 'Failed to fetch trending anime from LunarX' });
  }
});

// 2. Search Anime Shows
router.get('/search', async (req, res) => {
  try {
    const q = req.query.q || req.query.search || '';
    const limit = parseInt(req.query.limit, 10) || 12;
    if (!q.trim()) {
      return res.json([]);
    }
    const results = await lunarx.search(q, limit);
    res.json(results);
  } catch (err) {
    console.error('Anime /search error:', err);
    res.status(500).json({ error: 'Failed to search anime' });
  }
});

// 2b. Advanced Anime Browse & Filter
router.get('/browse', async (req, res) => {
  try {
    const { search, genre, tag, format, season, year, status, sort, page, limit } = req.query;
    const results = await lunarx.browse({
      search,
      genre,
      tag,
      format,
      season,
      year,
      status,
      sort: sort || 'TRENDING_DESC',
      page: parseInt(page, 10) || 1,
      perPage: parseInt(limit, 10) || 20
    });
    res.json(results);
  } catch (err) {
    console.error('Anime /browse error:', err);
    res.status(500).json({ error: 'Failed to browse anime catalog' });
  }
});


// 3. Get Full Show Info, Banners, Posters, Fanarts, and Logos
router.get('/info/:anilistId', async (req, res) => {
  try {
    const anilistId = req.params.anilistId;
    const info = await lunarx.getInfo(anilistId);
    res.json(info);
  } catch (err) {
    console.error(`LunarX /info/${req.params.anilistId} error:`, err);
    res.status(500).json({ error: err.message || 'Failed to fetch anime info' });
  }
});

// 4. Get Episode Catalog (Thumbnails, Titles, Summaries, Air Dates)
router.get('/episodes/:anilistId', async (req, res) => {
  try {
    const anilistId = req.params.anilistId;
    const episodes = await lunarx.getEpisodes(anilistId);
    res.json(episodes);
  } catch (err) {
    console.error(`LunarX /episodes/${req.params.anilistId} error:`, err);
    res.status(500).json({ error: err.message || 'Failed to fetch anime episodes' });
  }
});

// 5. Get Combined Info + Episodes (Ultra-fast single request)
router.get('/all/:anilistId', async (req, res) => {
  try {
    const anilistId = req.params.anilistId;
    const [info, episodes] = await Promise.all([
      lunarx.getInfo(anilistId),
      lunarx.getEpisodes(anilistId).catch(() => [])
    ]);
    res.json({
      ...info,
      episodes: episodes
    });
  } catch (err) {
    console.error(`LunarX /all/${req.params.anilistId} error:`, err);
    res.status(500).json({ error: err.message || 'Failed to fetch complete anime data' });
  }
});

// 5.1 Get Seasons & Franchise entries for an anime
router.get('/seasons/:anilistId', async (req, res) => {
  try {
    const anilistId = req.params.anilistId;
    const info = await lunarx.getInfo(anilistId);
    res.json(info.seasons || []);
  } catch (err) {
    console.error(`LunarX /seasons/${req.params.anilistId} error:`, err);
    res.status(500).json({ error: err.message || 'Failed to fetch anime seasons' });
  }
});


// 5b. Decryption Keys status and remote sync
router.get('/keys/sync', async (req, res) => {
  try {
    const keys = await lunarx.getDecryptionKeys(null, true);
    discordNotifier.notifyAlert(
      'LunarX Decryption Keys Synced',
      `Keys refreshed from remote source.\naxis: \`${discordNotifier.summarizeSecret(keys?.axis)}\`\npitch: \`${discordNotifier.summarizeSecret(keys?.pitch)}\``,
      { level: 'info', dedupeKey: 'lunarx_keys_sync', cooldownMs: 5 * 60 * 1000 }
    );
    res.json({ success: true, keys, source: 'synced' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/keys', (req, res) => {
  const { axis, pitch } = req.body || {};
  if (!axis || !pitch) {
    return res.status(400).json({ success: false, error: 'axis and pitch required' });
  }
  lunarx.axis = axis;
  lunarx.pitch = pitch;
  lunarx.globalKeys = { axis, pitch, timestamp: Date.now() };
  lunarx.saveKeysToDisk(axis, pitch);
  discordNotifier.notifyAlert(
    'LunarX Decryption Keys Updated',
    `Keys were updated manually via \`POST /keys\`.\naxis: \`${discordNotifier.summarizeSecret(axis)}\`\npitch: \`${discordNotifier.summarizeSecret(pitch)}\``,
    { level: 'info' }
  );
  res.json({ success: true, message: 'Keys updated' });
});

// 6. Get Decrypted Video Stream with Timestamps & Subtitles
router.get(['/stream/:anilistId/:epNum', '/watch/:anilistId/:epNum'], async (req, res) => {
  try {
    const { anilistId, epNum } = req.params;
    const host = req.query.host || 'zuna';
    const type = req.query.type || 'sub';

    const stream = await lunarx.getStream(anilistId, epNum, host, type);
    res.json(stream);
  } catch (err) {
    console.error(`LunarX /stream/${req.params.anilistId}/${req.params.epNum} error:`, err);
    discordNotifier.notifyAlert(
      'LunarX Stream Lookup Failed',
      `AniList \`${req.params.anilistId}\` Ep \`${req.params.epNum}\` (${req.query.host || 'zuna'} / ${req.query.type || 'sub'})\nError: \`${err.message}\``,
      { level: 'warn', dedupeKey: `lunarx_stream:${req.params.anilistId}`, cooldownMs: 5 * 60 * 1000 }
    );
    res.status(500).json({ error: err.message || 'Failed to fetch playable stream' });
  }
});

// SSRF Protection: Validate that upstream URLs target legitimate public hosts and not internal/cloud metadata networks
function isSafeUpstreamUrl(urlStr) {
  try {
    if (!urlStr || typeof urlStr !== 'string') return false;
    const parsed = new URL(urlStr);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    const hostname = parsed.hostname.toLowerCase();
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '169.254.169.254' ||
      hostname === '0.0.0.0' ||
      hostname === '::1' ||
      hostname.startsWith('10.') ||
      hostname.startsWith('192.168.') ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname) ||
      hostname.startsWith('169.254.') ||
      hostname.endsWith('.internal') ||
      hostname.endsWith('.local')
    ) {
      return false;
    }
    return true;
  } catch (e) {
    return false;
  }
}

// Helper to fetch with redirect handling and SSRF safeguards
function fetchWithRedirects(targetUrl, headers, maxRedirects = 3) {
  return new Promise((resolve, reject) => {
    function doRequest(currentUrl, redirectsLeft) {
      if (!isSafeUpstreamUrl(currentUrl)) {
        return reject(new Error('Blocked request to prohibited host or internal network'));
      }
      const client = currentUrl.startsWith('https://') ? https : http;
      const req = client.get(currentUrl, { headers }, res => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          const redirectUrl = res.headers.location.startsWith('http')
            ? res.headers.location
            : new URL(res.headers.location, currentUrl).href;
          res.resume(); // Discard data
          return doRequest(redirectUrl, redirectsLeft - 1);
        }
        resolve({ res, finalUrl: currentUrl });
      });
      req.on('error', reject);
      req.setTimeout(15000, () => {
        req.destroy();
        reject(new Error('Proxy request timed out'));
      });
    }
    doRequest(targetUrl, maxRedirects);
  });
}

function getUpstreamHeaders(targetUrl, reqReferer, reqOrigin) {
  let referer = reqReferer;
  let origin = reqOrigin;

  // Filter out any internal, client or proxy referers passed in queries
  if (referer && (
    referer.includes('vercel.app') ||
    referer.includes('localhost') ||
    referer.includes('13.202.95.5') ||
    referer.includes('16.179.30.197') ||
    referer.includes('127.0.0.1') ||
    referer.includes('anime-shubh') ||
    referer.includes('/api/lunarx') ||
      referer.includes('/watch') ||
      referer.includes('/video-player')
  )) {
    referer = null;
    origin = null;
  }

  // 1. Flixcloud / Vault CDNs / _v8 / _v7 / token=eyJ
  if (
    targetUrl.includes('flixcloud') ||
    targetUrl.includes('fernbucket') ||
    targetUrl.includes('miragecdn') ||
    targetUrl.includes('negativestatuscdn') ||
    targetUrl.includes('vividcdn') ||
    targetUrl.includes('fallencdn') ||
    targetUrl.includes('matrixcdn') ||
    targetUrl.includes('furrycdn') ||
    targetUrl.includes('monsooncdn') ||
    targetUrl.includes('quarrycdn') ||
    targetUrl.includes('surgecdn') ||
    targetUrl.includes('prismcdn') ||
    targetUrl.includes('vault-') ||
    targetUrl.includes('/_v8/') ||
    targetUrl.includes('/_v7/') ||
    targetUrl.includes('token=eyJ')
  ) {
    referer = 'https://lunarx.to/';
    origin = 'https://lunarx.to';
  } else if (targetUrl.includes('megavid') || targetUrl.includes('animex.one')) {
    referer = (referer && (referer.includes('animex') || referer.includes('megavid'))) ? referer : 'https://animex.one/';
    origin = 'https://animex.one';
  } else if (targetUrl.includes('dramahot') || targetUrl.includes('drama1.cfd') || targetUrl.includes('zokoanime')) {
    referer = 'https://zokoanime.video/';
    origin = 'https://zokoanime.video';
  } else if (
    targetUrl.includes('nexabloom') ||
    targetUrl.includes('veloxcdn') ||
    targetUrl.includes('voyage') ||
    targetUrl.includes('megaplay') ||
    targetUrl.includes('horizon') ||
    targetUrl.includes('broforgotsave') ||
    targetUrl.includes('playercdn') ||
    (!referer && (
      /\/anime\/[a-f0-9]{32}\//i.test(targetUrl) ||
      /seg-\d+/i.test(targetUrl) ||
      /-v\d+-a\d+/i.test(targetUrl) ||
      /index-f\d+/i.test(targetUrl)
    ))
  ) {
    referer = 'https://megaplay.buzz/';
    origin = 'https://megaplay.buzz';
  } else if (targetUrl.includes('krussdomi') || targetUrl.includes('kaa.lt')) {
    referer = 'https://kaa.lt/';
    origin = 'https://kaa.lt';
  } else if (targetUrl.includes('echovideo')) {
    referer = (referer && referer.includes('echovideo')) ? referer : 'https://play.echovideo.ru/';
    origin = 'https://play.echovideo.ru';
  } else if (!referer) {
    referer = 'https://lunarx.to/';
    origin = 'https://lunarx.to';
  }

  return {
    referer,
    origin,
    headers: {
      ...(referer ? { 'Referer': referer } : {}),
      ...(origin ? { 'Origin': origin } : {}),
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    }
  };
}

// Helper to recursively decode query params if they were double/triple-encoded
function safelyDecode(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return urlStr;
  let decoded = urlStr.trim();
  let count = 0;
  while (!decoded.startsWith('http://') && !decoded.startsWith('https://') && decoded.includes('%') && count < 5) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
      count++;
    } catch (e) {
      break;
    }
  }
  return decoded;
}

// Helper to properly resolve relative and root-relative URLs in M3U8 playlists
function resolvePlaylistUrl(relativeOrAbsolute, baseFullUrl, baseDirectoryUrl) {
  if (!relativeOrAbsolute) return '';
  const trimmed = relativeOrAbsolute.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
  if (trimmed.startsWith('//')) return 'https:' + trimmed;
  try {
    const baseObj = new URL(baseFullUrl);
    const resolved = new URL(trimmed, baseFullUrl);
    // Preserve authentication/security query parameters (e.g. JWT token=eyJ...) from base playlist if child URL has none
    if (baseObj.search && !resolved.search) {
      resolved.search = baseObj.search;
    }
    return resolved.href;
  } catch (e) {
    return (baseDirectoryUrl || '') + trimmed;
  }
}

// Helper to read a full response stream into a Buffer
function readStreamToBuffer(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', c => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

// Helper to refresh an expired child playlist URL from its parent master playlist
async function refreshChildPlaylistUrl(masterEntry, matchKey) {
  if (!masterEntry || !masterEntry.url || !matchKey) return null;
  try {
    const mUp = getUpstreamHeaders(masterEntry.url, masterEntry.r, masterEntry.o);
    const { res: mRes, finalUrl: mFinalUrl } = await fetchWithRedirects(masterEntry.url, mUp.headers);
    if (mRes.statusCode !== 200) {
      mRes.resume();
      return null;
    }
    const mBody = (await readStreamToBuffer(mRes)).toString('utf8');
    const mBase = mFinalUrl.substring(0, mFinalUrl.lastIndexOf('/') + 1);
    const mLines = mBody.split('\n');

    if (matchKey.startsWith('audio:')) {
      const [, wantLang, wantName] = matchKey.split(':');
      for (const raw of mLines) {
        const line = raw.trim();
        if (!line.startsWith('#EXT-X-MEDIA:TYPE=AUDIO') || !line.includes('URI="')) continue;
        const lMatch = line.match(/LANGUAGE="([^"]+)"/i);
        const nMatch = line.match(/NAME="([^"]+)"/i);
        const lang = lMatch ? lMatch[1] : '';
        const name = nMatch ? nMatch[1] : '';
        if ((wantLang && lang === wantLang) || (wantName && name === wantName)) {
          const uriM = line.match(/URI="([^"]+)"/);
          if (uriM) return resolvePlaylistUrl(uriM[1], mFinalUrl, mBase);
        }
      }
    } else if (matchKey.startsWith('video:')) {
      const wantRes = matchKey.slice('video:'.length);
      let firstVariant = null;
      for (let i = 0; i < mLines.length; i++) {
        const line = mLines[i].trim();
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
          const next = (mLines[i + 1] || '').trim();
          if (next && !next.startsWith('#')) {
            const resolved = resolvePlaylistUrl(next, mFinalUrl, mBase);
            if (!firstVariant) firstVariant = resolved;
            if (wantRes && line.includes(wantRes)) return resolved;
          }
        }
      }
      return firstVariant;
    }
  } catch (e) {
    console.warn('[Proxy M3U8] Failed to refresh child playlist from master:', e.message);
  }
  return null;
}

// 7. HLS M3U8 Playlist Stream Proxy (Stealth encrypted token or legacy query params)
router.get(['/hls/live.m3u8', '/proxy/m3u8', '/proxy/playlist.m3u8'], async (req, res) => {
  try {
    let targetUrl = null;
    let reqRef = null;
    let reqOrig = null;
    let isDub = false;
    let masterId = null;
    let matchKey = null;

    if (req.query.t) {
      const tokenData = decryptStreamToken(req.query.t);
      if (tokenData && tokenData.u) {
        targetUrl = tokenData.u;
        reqRef = tokenData.r || null;
        reqOrig = tokenData.o || null;
        isDub = tokenData.d === 1 || req.query.type === 'dub';
        masterId = tokenData.mid || null;
        matchKey = tokenData.mk || null;
      }
    }

    if (!targetUrl && req.query.url) {
      targetUrl = safelyDecode(req.query.url);
      reqRef = req.query.ref ? safelyDecode(req.query.ref) : null;
      reqOrig = req.query.orig ? safelyDecode(req.query.orig) : null;
      isDub = req.query.type === 'dub';
    }

    if (!targetUrl) {
      return res.status(400).send('Missing stream token or url');
    }

    if (!isSafeUpstreamUrl(targetUrl)) {
      return res.status(403).send('Forbidden: Prohibited upstream target');
    }

    const upstream = getUpstreamHeaders(targetUrl, reqRef, reqOrig);

    let fetchResult = await fetchWithRedirects(targetUrl, upstream.headers);
    if (fetchResult.res.statusCode === 403) {
      const altReferer = (upstream.referer === 'https://lunarx.to/' || upstream.referer === 'https://lunarx.to') ? 'https://megaplay.buzz/' : 'https://lunarx.to/';
      const altOrigin = (upstream.origin === 'https://lunarx.to' || upstream.origin === 'https://lunarx.to/') ? 'https://megaplay.buzz' : 'https://lunarx.to';
      console.warn(`[Proxy M3U8] Upstream 403 for ${targetUrl}, retrying with alternate referer ${altReferer}...`);
      const retryHeaders = {
        ...upstream.headers,
        'Referer': altReferer,
        'Origin': altOrigin
      };
      try {
        const retryResult = await fetchWithRedirects(targetUrl, retryHeaders);
        if (retryResult.res.statusCode === 200) {
          fetchResult = retryResult;
          upstream.referer = altReferer;
          upstream.origin = altOrigin;
        } else {
          retryResult.res.resume();
        }
      } catch (retryErr) { }
    }

    // If short-lived 120s child playlist token expired (401/403/410), refresh it transparently from parent master
    if ([401, 403, 410].includes(fetchResult.res.statusCode) && masterId && matchKey) {
      const masterEntry = masterRegistry.get(masterId);
      if (masterEntry) {
        const refreshedChildUrl = await refreshChildPlaylistUrl(masterEntry, matchKey);
        if (refreshedChildUrl && isSafeUpstreamUrl(refreshedChildUrl)) {
          try {
            fetchResult.res.resume();
            const childUp = getUpstreamHeaders(refreshedChildUrl, masterEntry.r, masterEntry.o);
            const refreshedRes = await fetchWithRedirects(refreshedChildUrl, childUp.headers);
            if (refreshedRes.res.statusCode === 200) {
              fetchResult = refreshedRes;
              upstream.referer = childUp.referer;
              upstream.origin = childUp.origin;
            }
          } catch (refreshErr) { }
        }
      }
    }

    const { res: upstreamRes, finalUrl } = fetchResult;

    if (upstreamRes.statusCode !== 200) {
      upstreamRes.resume();
      return res.status(upstreamRes.statusCode).send(`Stream upstream returned ${upstreamRes.statusCode}`);
    }

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    // Never cache playlists on Vercel Edge or browser because child playlist JWTs expire in ~120s
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

    let body = '';
    upstreamRes.on('data', chunk => body += chunk);
    upstreamRes.on('end', () => {
      const baseUrl = finalUrl.substring(0, finalUrl.lastIndexOf('/') + 1);
      const lines = body.split('\n');
      const targetQuality = req.query.quality ? req.query.quality.toLowerCase() : null;
      // Use root-relative proxyBase ("") so URLs are /api/stream/hls/...
      // This completely avoids Mixed Content warnings on HTTPS (Vercel, custom domains) while working natively on any host or port.
      const proxyBase = '';

      // Handle Master Playlists (#EXT-X-STREAM-INF)
      if (body.includes('#EXT-X-STREAM-INF')) {
        const mid = registerMasterPlaylist(finalUrl, upstream.referer, upstream.origin, isDub);
        const headerLines = [];
        const audioMediaLines = [];
        const variantPairs = [];
        let curInf = null;

        for (let i = 0; i < lines.length; i++) {
          let trimmed = lines[i].trim();
          if (!trimmed) continue;

          if (trimmed.startsWith('#EXT-X-STREAM-INF:')) {
            curInf = trimmed;
          } else if (curInf && !trimmed.startsWith('#')) {
            const fullUri = resolvePlaylistUrl(trimmed, finalUrl, baseUrl);
            variantPairs.push({ inf: curInf, uri: fullUri });
            curInf = null;
          } else if (trimmed.startsWith('#EXT-X-MEDIA:TYPE=AUDIO')) {
            const lMatch = trimmed.match(/LANGUAGE="([^"]+)"/i);
            const nMatch = trimmed.match(/NAME="([^"]+)"/i);
            const mk = `audio:${lMatch ? lMatch[1] : ''}:${nMatch ? nMatch[1] : ''}`;
            // Rewrite URI="..." in audio lines
            if (trimmed.includes('URI="')) {
              trimmed = trimmed.replace(/URI="([^"]+)"/g, (m, uri) => {
                const fullUri = resolvePlaylistUrl(uri, finalUrl, baseUrl);
                const up = getUpstreamHeaders(fullUri, upstream.referer, upstream.origin);
                const token = encryptStreamToken({ u: fullUri, r: up.referer, o: up.origin, d: isDub ? 1 : 0, mid, mk });
                if (fullUri.includes('.m3u8') || fullUri.includes('manifest') || fullUri.includes('playlist')) {
                  return `URI="${proxyBase}/api/stream/hls/live.m3u8?t=${token}"`;
                }
                return `URI="${proxyBase}/api/stream/hls/segment.ts?t=${token}"`;
              });
            }
            audioMediaLines.push(trimmed);
          } else {
            // Rewrite URI="..." in non-variant header lines (e.g. SUBTITLES, I-FRAME-STREAM-INF)
            if (trimmed.includes('URI="')) {
              const isPlaylistTag = trimmed.startsWith('#EXT-X-I-FRAME-STREAM-INF') || trimmed.startsWith('#EXT-X-MEDIA');
              trimmed = trimmed.replace(/URI="([^"]+)"/g, (m, uri) => {
                const fullUri = resolvePlaylistUrl(uri, finalUrl, baseUrl);
                const up = getUpstreamHeaders(fullUri, upstream.referer, upstream.origin);
                const token = encryptStreamToken({ u: fullUri, r: up.referer, o: up.origin, d: isDub ? 1 : 0 });
                if (isPlaylistTag || fullUri.includes('.m3u8') || fullUri.includes('manifest') || fullUri.includes('playlist')) {
                  return `URI="${proxyBase}/api/stream/hls/live.m3u8?t=${token}"`;
                }
                return `URI="${proxyBase}/api/stream/hls/segment.ts?t=${token}"`;
              });
            }
            headerLines.push(trimmed);
          }
        }

        // Deterministically reorder audio media lines so requested audio type is ALWAYS at index 0 (DEFAULT=YES)
        let orderedAudioLines = [];
        if (audioMediaLines.length > 0) {
          const engLines = [];
          const jpnLines = [];
          const otherAudio = [];

          for (const aLine of audioMediaLines) {
            const isEng = aLine.includes('LANGUAGE="eng"') || aLine.includes('NAME="English"') || aLine.includes('NAME="Dub"');
            const isJpn = aLine.includes('LANGUAGE="jpn"') || aLine.includes('NAME="Japanese"') || aLine.includes('NAME="Native"');
            if (isEng) engLines.push(aLine);
            else if (isJpn) jpnLines.push(aLine);
            else otherAudio.push(aLine);
          }

          if (isDub) {
            // English tracks FIRST with DEFAULT=YES, AUTOSELECT=YES
            const formattedEng = engLines.map((line, idx) => {
              let l = line.replace(/DEFAULT=(?:YES|NO)/g, idx === 0 ? 'DEFAULT=YES' : 'DEFAULT=NO')
                .replace(/AUTOSELECT=(?:YES|NO)/g, 'AUTOSELECT=YES');
              if (!l.includes('DEFAULT=')) l += (idx === 0 ? ',DEFAULT=YES,AUTOSELECT=YES' : ',DEFAULT=NO,AUTOSELECT=YES');
              return l;
            });
            // Japanese tracks SECOND with DEFAULT=NO, AUTOSELECT=NO
            const formattedJpn = jpnLines.map(line => {
              return line.replace(/DEFAULT=(?:YES|NO)/g, 'DEFAULT=NO')
                .replace(/AUTOSELECT=(?:YES|NO)/g, 'AUTOSELECT=NO');
            });
            orderedAudioLines = [...formattedEng, ...formattedJpn, ...otherAudio];
          } else {
            // Japanese tracks FIRST with DEFAULT=YES, AUTOSELECT=YES
            const formattedJpn = jpnLines.map((line, idx) => {
              let l = line.replace(/DEFAULT=(?:YES|NO)/g, idx === 0 ? 'DEFAULT=YES' : 'DEFAULT=NO')
                .replace(/AUTOSELECT=(?:YES|NO)/g, 'AUTOSELECT=YES');
              if (!l.includes('DEFAULT=')) l += (idx === 0 ? ',DEFAULT=YES,AUTOSELECT=YES' : ',DEFAULT=NO,AUTOSELECT=YES');
              return l;
            });
            // English tracks SECOND with DEFAULT=NO, AUTOSELECT=NO
            const formattedEng = engLines.map(line => {
              return line.replace(/DEFAULT=(?:YES|NO)/g, 'DEFAULT=NO')
                .replace(/AUTOSELECT=(?:YES|NO)/g, 'AUTOSELECT=NO');
            });
            orderedAudioLines = [...formattedJpn, ...formattedEng, ...otherAudio];
          }
        }

        const getDimensions = (item) => {
          const resMatch = item.inf.match(/RESOLUTION=(\d+)x(\d+)/i);
          let w = resMatch ? parseInt(resMatch[1], 10) : 0;
          let h = resMatch ? parseInt(resMatch[2], 10) : 0;
          if (!h) {
            const nameMatch = item.inf.match(/NAME="?(\d+)p?"?/i);
            if (nameMatch) h = parseInt(nameMatch[1], 10);
          }
          if (item.uri.includes('f1') && !h) h = 1080;
          if (item.uri.includes('f2') && !h) h = 720;
          if (item.uri.includes('f3') && !h) h = 480;
          return { w, h };
        };

        const isCorruptVariant = (item) => {
          const { w } = getDimensions(item);
          if (w === 854 || item.uri.includes('index-f3') || item.inf.includes('854x480')) return true;
          if (w > 0 && (w % 16 !== 0 || (w / 2) % 2 !== 0)) return true;
          return false;
        };

        let selectedVariants = variantPairs;
        if (targetQuality && targetQuality !== 'auto') {
          const matched = variantPairs.filter(v => {
            const { h } = getDimensions(v);
            return `${h}p` === targetQuality || v.inf.toLowerCase().includes(targetQuality);
          });
          if (matched.length > 0) selectedVariants = matched;
        } else {
          const hasCleanHd = variantPairs.some(v => {
            const { w, h } = getDimensions(v);
            return (h >= 720 || w >= 1280) && !isCorruptVariant(v);
          });

          if (hasCleanHd) {
            selectedVariants = variantPairs.filter(v => !isCorruptVariant(v));
          } else {
            selectedVariants = variantPairs.map(v => {
              if (v.inf.includes('854x480')) {
                return { ...v, inf: v.inf.replace(/854x480/g, '640x480') };
              }
              return v;
            });
          }
        }

        selectedVariants.sort((a, b) => {
          const dimA = getDimensions(a);
          const dimB = getDimensions(b);
          return (dimB.h || 0) - (dimA.h || 0);
        });

        const finalVariants = selectedVariants.length > 0 ? [selectedVariants[0]] : [];

        const outputLines = [...headerLines, ...orderedAudioLines];
        for (const v of finalVariants) {
          const up = getUpstreamHeaders(v.uri, upstream.referer, upstream.origin);
          const resTag = v.inf.match(/RESOLUTION=(\d+x\d+)/i)?.[1] || '';
          const token = encryptStreamToken({ u: v.uri, r: up.referer, o: up.origin, d: isDub ? 1 : 0, mid, mk: `video:${resTag}` });
          outputLines.push(v.inf);
          outputLines.push(`${proxyBase}/api/stream/hls/live.m3u8?t=${token}`);
        }

        return res.send(outputLines.join('\n'));
      }

      // Dynamically detect any CDN edge vault hostname from segment URLs in this playlist
      // (handles monsooncdn.space, quarrycdn.space, surgecdn.top, prismcdn.top, vividcdn.top, or any future CDN)
      const finalHost = (() => { try { return new URL(finalUrl).hostname; } catch { return ''; } })();
      let cdnVaultHost = null;
      for (const rawLine of lines) {
        const segTrimmed = rawLine.trim();
        if (!segTrimmed || segTrimmed.startsWith('#')) continue;
        const resolvedSeg = resolvePlaylistUrl(segTrimmed, finalUrl, baseUrl);
        try {
          const segHost = new URL(resolvedSeg).hostname;
          if (segHost && segHost !== finalHost && !segHost.includes('flixcloud.cc')) {
            cdnVaultHost = segHost;
            break;
          }
        } catch (e) { }
      }
      if (!cdnVaultHost) {
        const vaultPatternMatch = body.match(/https:\/\/(vault-[a-zA-Z0-9.-]+)/i);
        if (vaultPatternMatch) cdnVaultHost = vaultPatternMatch[1];
      }

      // Handle Media Playlists (segments)
      const rewritten = lines.map(line => {
        let trimmed = line.trim();
        if (!trimmed) return line;

        if (isDub && trimmed.startsWith('#EXT-X-MEDIA:TYPE=AUDIO')) {
          const isEng = trimmed.includes('LANGUAGE="eng"') || trimmed.includes('NAME="English"') || trimmed.includes('NAME="Dub"');
          const isJpn = trimmed.includes('LANGUAGE="jpn"') || trimmed.includes('NAME="Japanese"') || trimmed.includes('NAME="Native"');
          if (isEng) {
            trimmed = trimmed.replace(/DEFAULT=(?:YES|NO)/g, 'DEFAULT=YES').replace(/AUTOSELECT=(?:YES|NO)/g, 'AUTOSELECT=YES');
            if (!trimmed.includes('DEFAULT=')) trimmed += ',DEFAULT=YES,AUTOSELECT=YES';
          } else if (isJpn) {
            trimmed = trimmed.replace(/DEFAULT=(?:YES|NO)/g, 'DEFAULT=NO');
          }
        }

        if (trimmed.startsWith('#')) {
          if (trimmed.includes('URI="')) {
            return trimmed.replace(/URI="([^"]+)"/g, (m, uri) => {
              const fullUri = resolvePlaylistUrl(uri, finalUrl, baseUrl);
              const isKeyUri = fullUri.includes('key.bin') || fullUri.endsWith('.bin') || fullUri.includes('/key');
              const up = getUpstreamHeaders(fullUri, upstream.referer, upstream.origin);
              // Preserve original key.bin URL (e.g. fetch8.flixcloud.cc) and pass cdnVaultHost as fallback in `v`
              const tokenPayload = { u: fullUri, r: up.referer, o: up.origin, d: isDub ? 1 : 0 };
              if (isKeyUri && cdnVaultHost) tokenPayload.v = cdnVaultHost;
              const token = encryptStreamToken(tokenPayload);
              if (fullUri.includes('.m3u8') || fullUri.includes('manifest') || fullUri.includes('playlist')) {
                return `URI="${proxyBase}/api/stream/hls/live.m3u8?t=${token}"`;
              }
              return `URI="${proxyBase}/api/stream/hls/segment.ts?t=${token}"`;
            });
          }
          return trimmed;
        }

        // Line is a URI: sub-playlist or segment
        const fullUrl = resolvePlaylistUrl(trimmed, finalUrl, baseUrl);
        const up = getUpstreamHeaders(fullUrl, upstream.referer, upstream.origin);
        const token = encryptStreamToken({ u: fullUrl, r: up.referer, o: up.origin, d: isDub ? 1 : 0 });
        if (fullUrl.includes('.m3u8') || fullUrl.includes('manifest') || fullUrl.includes('playlist')) {
          return `${proxyBase}/api/stream/hls/live.m3u8?t=${token}`;
        }
        return `${proxyBase}/api/stream/hls/segment.ts?t=${token}`;
      }).join('\n');

      res.send(rewritten);
    });
  } catch (err) {
    console.error('M3U8 proxy error:', err.message);
    discordNotifier.notifyAlert(
      'LunarX M3U8 Proxy Error',
      `Error: \`${err.message}\``,
      { level: 'warn', dedupeKey: 'lunarx_m3u8_fail', cooldownMs: 5 * 60 * 1000 }
    );
    if (!res.headersSent) res.status(502).send('Failed to fetch M3U8 stream');
  }
});

// 8. HLS Video Segment Proxy (Decodes encrypted token and streams chunks securely)
router.get(['/hls/segment.ts', '/proxy/segment'], async (req, res) => {
  try {
    let targetUrl = null;
    let reqRef = null;
    let reqOrig = null;
    let tokenVaultHost = null;

    if (req.query.t) {
      const tokenData = decryptStreamToken(req.query.t);
      if (tokenData && tokenData.u) {
        targetUrl = tokenData.u;
        reqRef = tokenData.r || null;
        reqOrig = tokenData.o || null;
        tokenVaultHost = tokenData.v || null;
      }
    }

    if (!targetUrl && req.query.url) {
      targetUrl = safelyDecode(req.query.url);
      reqRef = req.query.ref ? safelyDecode(req.query.ref) : null;
      reqOrig = req.query.orig ? safelyDecode(req.query.orig) : null;
    }

    if (!targetUrl) {
      return res.status(400).send('Missing segment token or url');
    }

    if (!isSafeUpstreamUrl(targetUrl)) {
      return res.status(403).send('Forbidden: Prohibited upstream target');
    }

    const isKeyRequest = targetUrl.includes('key.bin') || targetUrl.endsWith('.bin') || targetUrl.includes('/key');
    const { referer, origin, headers } = getUpstreamHeaders(targetUrl, reqRef, reqOrig);
    if (req.headers.range && !isKeyRequest) {
      headers['Range'] = req.headers.range;
    }

    // For AES-128 key.bin requests, strictly verify we got a valid 16-byte binary key (not a 403/200 Cloudflare HTML challenge)
    if (isKeyRequest) {
      const candidateUrls = [targetUrl];
      if (tokenVaultHost && targetUrl.includes('flixcloud.cc')) {
        candidateUrls.push(targetUrl.replace(/[a-zA-Z0-9-]+\.flixcloud\.cc/, tokenVaultHost));
      }
      if (targetUrl.includes('flixcloud.cc') || targetUrl.includes('vault-')) {
        const knownVaults = [
          'vault-94.monsooncdn.space',
          'vault-94.quarrycdn.space',
          'vault-93.monsooncdn.space',
          'vault-92.monsooncdn.space',
          'vault-91.monsooncdn.space',
          'vault-92.vividcdn.top',
          'vault-91.vividcdn.top',
          'vault-93.vividcdn.top',
          'vault-94.vividcdn.top',
          'vault-94.surgecdn.top',
          'vault-92.prismcdn.top',
          'vault-91.surgecdn.top',
          'vault-93.surgecdn.top'
        ];
        for (const vHost of knownVaults) {
          const rewritten = targetUrl.replace(/[a-zA-Z0-9-]+\.(?:flixcloud\.cc|[a-zA-Z0-9-]+\.(?:space|top|lol|xyz|net))/, vHost);
          if (!candidateUrls.includes(rewritten)) candidateUrls.push(rewritten);
        }
      }

      const headerVariants = [
        headers,
        { ...headers, 'Referer': 'https://lunarx.cz/', 'Origin': 'https://lunarx.cz' },
        { ...headers, 'Referer': 'https://megaplay.buzz/', 'Origin': 'https://megaplay.buzz' }
      ];

      let keyBuf = null;
      for (const cUrl of candidateUrls) {
        if (!isSafeUpstreamUrl(cUrl)) continue;
        for (const hSet of headerVariants) {
          try {
            const { res: kRes } = await fetchWithRedirects(cUrl, hSet);
            if (kRes.statusCode === 200) {
              const buf = await readStreamToBuffer(kRes);
              if (buf.length === 16) {
                keyBuf = buf;
                break;
              }
            } else {
              kRes.resume();
            }
          } catch (e) { }
        }
        if (keyBuf) break;
      }

      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');

      if (!keyBuf) {
        discordNotifier.notifyAlert(
          'AES-128 Key Fetch Failed',
          `All vault candidates failed to return a valid 16-byte encryption key.`,
          { level: 'error', dedupeKey: 'lunarx_key_fail', cooldownMs: 5 * 60 * 1000 }
        );
        res.setHeader('Cache-Control', 'no-store');
        return res.status(502).send('Failed to fetch valid encryption key');
      }

      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', '16');
      return res.status(200).send(keyBuf);
    }

    let fetchResult = await fetchWithRedirects(targetUrl, headers);
    if (fetchResult.res.statusCode === 403 || fetchResult.res.statusCode === 404) {
      const altReferer = (referer === 'https://lunarx.to/' || referer === 'https://lunarx.to') ? 'https://megaplay.buzz/' : 'https://lunarx.to/';
      const altOrigin = (origin === 'https://lunarx.to' || origin === 'https://lunarx.to/') ? 'https://megaplay.buzz' : 'https://lunarx.to';
      console.warn(`[Proxy Segment] Upstream ${fetchResult.res.statusCode} for segment, retrying with alternate referer ${altReferer}...`);
      const retryHeaders = {
        ...headers,
        'Referer': altReferer,
        'Origin': altOrigin
      };
      try {
        const retryResult = await fetchWithRedirects(targetUrl, retryHeaders);
        if (retryResult.res.statusCode === 200 || retryResult.res.statusCode === 206) {
          fetchResult.res.resume();
          fetchResult = retryResult;
        } else {
          retryResult.res.resume();
        }
      } catch (retryErr) { }
    }

    const { res: upstreamRes } = fetchResult;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    if (upstreamRes.statusCode >= 200 && upstreamRes.statusCode < 300) {
      res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }

    res.status(upstreamRes.statusCode);

    let contentType = upstreamRes.headers['content-type'] || 'video/mp2t';
    if (contentType.includes('image/') || contentType.includes('application/octet-stream') || !contentType) {
      contentType = 'video/mp2t';
    }
    res.setHeader('Content-Type', contentType);
    if (upstreamRes.headers['content-length']) res.setHeader('Content-Length', upstreamRes.headers['content-length']);
    if (upstreamRes.headers['content-range']) res.setHeader('Content-Range', upstreamRes.headers['content-range']);
    if (upstreamRes.headers['accept-ranges']) res.setHeader('Accept-Ranges', upstreamRes.headers['accept-ranges']);

    upstreamRes.pipe(res);
  } catch (err) {
    console.error('Segment proxy error:', err.message);
    discordNotifier.notifyAlert(
      'LunarX Segment Proxy Error',
      `Error: \`${err.message}\``,
      { level: 'warn', dedupeKey: 'lunarx_seg_fail', cooldownMs: 5 * 60 * 1000 }
    );
    if (!res.headersSent) res.status(502).send('Segment fetch error');
  }
});

// Helper to convert ASS/SSA subtitles to standard WebVTT
function convertAssToVtt(assText) {
  function assTimeToVtt(timeStr) {
    if (!timeStr) return '00:00:00.000';
    const parts = timeStr.trim().split(':');
    let h = '00', m = '00', s = '00.000';
    if (parts.length === 3) {
      h = parts[0].padStart(2, '0');
      m = parts[1].padStart(2, '0');
      const secParts = parts[2].split('.');
      const sec = secParts[0].padStart(2, '0');
      const ms = (secParts[1] || '0').padEnd(3, '0').slice(0, 3);
      s = `${sec}.${ms}`;
    } else if (parts.length === 2) {
      m = parts[0].padStart(2, '0');
      const secParts = parts[1].split('.');
      const sec = secParts[0].padStart(2, '0');
      const ms = (secParts[1] || '0').padEnd(3, '0').slice(0, 3);
      s = `${sec}.${ms}`;
    }
    return `${h}:${m}:${s}`;
  }

  const lines = assText.replace(/\r\n|\r/g, '\n').split('\n');
  const vttLines = ['WEBVTT\n'];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('Dialogue:')) {
      const withoutPrefix = line.substring(9).trim();
      let commaCount = 0;
      const parts = [];
      let cur = '';
      for (let j = 0; j < withoutPrefix.length; j++) {
        if (withoutPrefix[j] === ',' && commaCount < 9) {
          parts.push(cur.trim());
          cur = '';
          commaCount++;
        } else {
          cur += withoutPrefix[j];
        }
      }
      parts.push(cur.trim());

      if (parts.length >= 10) {
        const start = assTimeToVtt(parts[1]);
        const end = assTimeToVtt(parts[2]);
        const text = parts[9]
          .replace(/\\N/g, '\n')
          .replace(/\\n/g, '\n')
          .replace(/\\h/g, ' ')
          .replace(/\{[^}\n]*\}/g, '')
          .trim();
        if (text) {
          vttLines.push(`${start} --> ${end}\n${text}\n`);
        }
      }
    }
  }
  return vttLines.join('\n');
}

// 9. Subtitle VTT Proxy (Decodes encrypted token and streams clean VTT)
router.get(['/hls/sub.vtt', '/proxy/subtitle'], async (req, res) => {
  try {
    let targetUrl = null;
    let reqRef = null;
    let reqOrig = null;

    if (req.query.t) {
      const tokenData = decryptStreamToken(req.query.t);
      if (tokenData && tokenData.u) {
        targetUrl = tokenData.u;
        reqRef = tokenData.r || null;
        reqOrig = tokenData.o || null;
      }
    }

    if (!targetUrl && req.query.url) {
      targetUrl = safelyDecode(req.query.url);
      reqRef = req.query.ref ? safelyDecode(req.query.ref) : null;
      reqOrig = req.query.orig ? safelyDecode(req.query.orig) : null;
    }

    if (!targetUrl) {
      return res.status(400).send('Missing subtitle token or url');
    }

    if (!isSafeUpstreamUrl(targetUrl)) {
      return res.status(403).send('Forbidden: Prohibited upstream target');
    }

    const { headers } = getUpstreamHeaders(targetUrl, reqRef, reqOrig);
    const { res: upstreamRes } = await fetchWithRedirects(targetUrl, headers);

    let rawBody = '';
    upstreamRes.setEncoding('utf8');
    upstreamRes.on('data', chunk => { rawBody += chunk; });
    upstreamRes.on('end', () => {
      let finalVtt = rawBody;
      if (rawBody.includes('[Script Info]') || rawBody.includes('Dialogue:')) {
        finalVtt = convertAssToVtt(rawBody);
      } else if (!rawBody.trim().startsWith('WEBVTT')) {
        // Normalize SRT timestamps (00:01:23,456 -> 00:01:23.456) for WebVTT compatibility
        const normalizedSrt = rawBody.trim().replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
        finalVtt = `WEBVTT\n\n${normalizedSrt}`;
      }

      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Cache-Control', 'public, max-age=86400');

      res.status(upstreamRes.statusCode || 200).send(finalVtt);
    });
  } catch (err) {
    console.error('Subtitle proxy error:', err.message);
    if (!res.headersSent) res.status(502).send('Subtitle fetch error');
  }
});

router.options(['/hls/*', '/proxy/*'], (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.status(204).end();
});

module.exports = router;

