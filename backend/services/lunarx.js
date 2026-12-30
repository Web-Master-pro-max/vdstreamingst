const https = require('https');
const http = require('http');
const zlib = require('zlib');
const vm = require('vm');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { encryptStreamToken } = require('./StreamSecurity');

// Verified extraction keys and dynamic decoder defaults for LunarX vermillion cipher
const DEFAULT_AXIS = 'dCFXBL2OibgAGy0pM3DuLU3ETCRu1RPB18QMKfkkEtl9TY78NkMLJe2lT21yTiJRA10';
const DEFAULT_PITCH = 'mnhnevb1CSWecBLv96KR7IvaBG4R3X03NvbJbPDTAGxd2lDzeGD1tECv1PForwABrZ4RL1g3jhLH7QUNP3rTMISifFRx';
const DEFAULT_DECODER_CONFIG = {
  salt: '99738650c29f6003ee3ca9d6f16cc646',
  version: 'rhoj5ipq',
  magic: [51, 59, 74],
  blendMul: 83,
  blendAdd: 29
};
const KEYS_CACHE_FILE = path.join(__dirname, '..', 'data', 'lunarx_keys.json');

class LunarXService {
  constructor() {
    this.apiHost = 'api.lunarx.cz';
    this.fallbackApiHosts = ['api.lunarx.cz', 'api.lunarx.to'];
    this.siteOrigins = ['https://lunarx.cz', 'https://lunarx.to'];
    this.axis = DEFAULT_AXIS;
    this.pitch = DEFAULT_PITCH;
    this.decoderConfig = { ...DEFAULT_DECODER_CONFIG };
    this.globalKeys = null;
    this._keyRefreshPromise = null;
    this._lastFailedKeyRefreshAt = 0;
    this._keyRefreshCooldownMs = 5 * 60 * 1000; // Back off 5 min when upstream key extraction fails
    this.cache = new Map();
    this.malIdCache = new Map();
    this.aniSkipCache = new Map();
    this.cacheTTL = 15 * 60 * 1000; // 15 minutes TTL for metadata
    this.loadCachedKeysFromDisk();

    // Warm up live keys shortly after startup so fresh containers immediately sync
    const startupTimer = setTimeout(() => {
      this.getDecryptionKeys(21, true).catch(err => {
        console.warn('[LunarX] Startup key refresh warning:', err.message);
      });
    }, 2500);
    if (startupTimer.unref) startupTimer.unref();

    // Periodic background key maintenance (runs every 10 minutes to keep live keys hot and fresh)
    this.keyRefreshInterval = setInterval(() => {
      this.getDecryptionKeys(21, true).catch(err => {
        console.warn('[LunarX] Background key refresh warning:', err.message);
      });
    }, 10 * 60 * 1000);
    if (this.keyRefreshInterval.unref) this.keyRefreshInterval.unref();
  }

  loadCachedKeysFromDisk() {
    try {
      if (fs.existsSync(KEYS_CACHE_FILE)) {
        const raw = fs.readFileSync(KEYS_CACHE_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && parsed.decoderConfig && parsed.decoderConfig.salt && parsed.decoderConfig.version) {
          this.decoderConfig = {
            ...DEFAULT_DECODER_CONFIG,
            ...parsed.decoderConfig
          };
        }
        if (parsed && parsed.axis && parsed.pitch) {
          this.axis = parsed.axis;
          this.pitch = parsed.pitch;
          this.globalKeys = {
            axis: parsed.axis,
            pitch: parsed.pitch,
            timestamp: parsed.updatedAt || Date.now()
          };
          console.log('[LunarX] Loaded cipher keys from disk cache');
          return true;
        }
      }
    } catch (e) {
      console.warn('[LunarX] Failed to read keys from disk:', e.message);
    }
    return false;
  }

  saveKeysToDisk(axis, pitch, decoderConfig = this.decoderConfig) {
    try {
      const dir = path.dirname(KEYS_CACHE_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(KEYS_CACHE_FILE, JSON.stringify({
        axis,
        pitch,
        decoderConfig,
        updatedAt: Date.now()
      }, null, 2), 'utf8');
      console.log('[LunarX] Saved live cipher keys to disk cache');
    } catch (e) {
      console.warn('[LunarX] Failed to save keys to disk:', e.message);
    }
  }

  // Blend algorithm matching LunarX bundle 817263 / 148453
  blend(e, t, blendMul = this.decoderConfig?.blendMul || 83, blendAdd = this.decoderConfig?.blendAdd || 29) {
    if (!e || !t) return [];
    const hash = crypto.createHash('sha256').update(e + '\x01' + t).digest();
    const len = Math.max(e.length, t.length);
    const a = new Array(len);
    for (let n = 0; n < len; n++) {
      a[n] = (e.charCodeAt(n % e.length) ^ t.charCodeAt(n % t.length) ^ hash[n % 32] ^ (blendMul * n + blendAdd & 255)) & 255;
    }
    return a;
  }

  // Decrypt base64-xor obfuscated stream URLs
  decryptM3u8(encryptedUrl, customAxis, customPitch) {
    if (!encryptedUrl) return null;
    if (encryptedUrl.startsWith('http://') || encryptedUrl.startsWith('https://')) {
      return encryptedUrl;
    }
    const ax = customAxis || this.axis;
    const pi = customPitch || this.pitch;
    try {
      const n = this.blend(ax, pi);
      const b64 = encryptedUrl.replace(/-/g, '+').replace(/_/g, '/');
      const bin = Buffer.from(b64, 'base64').toString('binary');
      const chars = Array.from(bin).map((c, idx) => c.charCodeAt(0) ^ n[idx % n.length]);
      const decrypted = String.fromCharCode(...chars);
      if (decrypted.startsWith('http://') || decrypted.startsWith('https://')) {
        return decrypted;
      }
      return null;
    } catch (err) {
      console.error('[LunarX] Failed to decrypt m3u8:', err.message);
      return null;
    }
  }

  // Sanitize AniList descriptions (strip raw HTML tags like <br>, <i>, <p> while preserving spacing)
  cleanDescription(desc) {
    if (!desc) return '';
    return String(desc)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&#039;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }


  // Universal GET JSON helper with LunarX headers and multi-host fallback
  async get(path, bypassCache = false) {
    const isStreamSource = path.includes('/vermillion/sources') || path.includes('/3rdprovider');
    const effectiveTTL = isStreamSource ? 60 * 1000 : this.cacheTTL;

    const cacheKey = `GET:${path}`;
    if (!bypassCache) {
      const cached = this.cache.get(cacheKey);
      if (cached && (Date.now() - cached.timestamp < effectiveTTL)) {
        return cached.data;
      }
    }

    const hosts = Array.isArray(this.fallbackApiHosts) && this.fallbackApiHosts.length
      ? this.fallbackApiHosts
      : [this.apiHost];

    let lastErr = null;
    const requestJson = (targetUrl, redirectsLeft = 2) => new Promise((resolve, reject) => {
      const client = targetUrl.startsWith('http://') ? http : https;
      const req = client.get(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/plain, */*',
          'Referer': 'https://lunarx.cz/',
          'Origin': 'https://lunarx.cz'
        }
      }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          const nextUrl = res.headers.location.startsWith('http')
            ? res.headers.location
            : new URL(res.headers.location, targetUrl).href;
          res.resume();
          return resolve(requestJson(nextUrl, redirectsLeft - 1));
        }
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(body));
            } catch (e) {
              reject(new Error(`Failed to parse JSON from ${targetUrl}: ${e.message}`));
            }
          } else {
            reject(new Error(`LunarX API request to ${targetUrl} failed with status ${res.statusCode}`));
          }
        });
      });

      req.on('error', (err) => reject(err));
      req.setTimeout(12000, () => {
        req.destroy();
        reject(new Error(`LunarX API request to ${targetUrl} timed out`));
      });
    });

    for (const host of hosts) {
      try {
        const parsed = await requestJson(`https://${host}${path}`);
        this.cache.set(cacheKey, { data: parsed, timestamp: Date.now() });
        return parsed;
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr || new Error(`LunarX API request to ${path} failed`);
  }

  // Get seasonal trending anime (via AniList GraphQL live metrics with upstream fallback)
  async getTrending() {
    const cacheKey = 'trending:metrics';
    const cached = this.cache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < this.cacheTTL)) {
      return cached.data;
    }

    const formatMedia = (item) => {
      if (!item) return null;
      return {
        anilistId: item.id,
        title: item.title?.english || item.title?.romaji || item.title?.userPreferred || 'Untitled Anime',
        romajiTitle: item.title?.romaji,
        englishTitle: item.title?.english,
        poster: item.coverImage?.extraLarge || item.coverImage?.large || null,
        banner: item.bannerImage || null,
        score: item.averageScore || null,
        format: item.format || 'TV',
        seasonYear: item.seasonYear || null,
        popularity: item.popularity || 0,
        trending: item.trending || 0,
        genres: item.genres || [],
        isLunar: true
      };
    };

    // Primary: Query official AniList GraphQL directly (real-time Tokyo & global metrics, 100% reliable)
    try {
      const gqlQuery = `
        query {
          trending: Page(page: 1, perPage: 12) {
            media(sort: TRENDING_DESC, type: ANIME, isAdult: false) {
              id
              title { english romaji userPreferred }
              coverImage { extraLarge large }
              bannerImage
              averageScore
              format
              seasonYear
              genres
              episodes
            }
          }
          popular: Page(page: 1, perPage: 12) {
            media(sort: POPULARITY_DESC, type: ANIME, isAdult: false) {
              id
              title { english romaji userPreferred }
              coverImage { extraLarge large }
              bannerImage
              averageScore
              format
              seasonYear
              genres
              episodes
            }
          }
          upcoming: Page(page: 1, perPage: 12) {
            media(status: NOT_YET_RELEASED, sort: POPULARITY_DESC, type: ANIME, isAdult: false) {
              id
              title { english romaji userPreferred }
              coverImage { extraLarge large }
              bannerImage
              averageScore
              format
              seasonYear
              genres
              episodes
            }
          }
        }
      `;

      const aniListData = await new Promise((resolve, reject) => {
        const postData = JSON.stringify({ query: gqlQuery });
        const req = https.request('https://graphql.anilist.co', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          }
        }, res => {
          let body = '';
          res.on('data', c => body += c);
          res.on('end', () => {
            try {
              const json = JSON.parse(body);
              if (json && json.data) resolve(json.data);
              else reject(new Error('Invalid AniList GraphQL response'));
            } catch (e) {
              reject(e);
            }
          });
        });

        req.on('error', err => reject(err));
        req.setTimeout(8000, () => {
          req.destroy();
          reject(new Error('AniList GraphQL trending query timed out'));
        });
        req.write(postData);
        req.end();
      });

      const formatted = {
        popularThisSeason: (aniListData.popular?.media || []).map(formatMedia).filter(Boolean),
        trendingNow: (aniListData.trending?.media || []).map(formatMedia).filter(Boolean),
        upcomingNextSeason: (aniListData.upcoming?.media || []).map(formatMedia).filter(Boolean)
      };

      if (formatted.popularThisSeason.length > 0 || formatted.trendingNow.length > 0) {
        this.cache.set(cacheKey, { data: formatted, timestamp: Date.now() });
        return formatted;
      }
    } catch (gqlErr) {
      console.warn('[LunarX] AniList GraphQL trending query failed, trying upstream LunarX API:', gqlErr.message);
    }

    // Secondary fallback: upstream LunarX API
    try {
      const res = await this.get('/api/animes/trending');
      const data = res.data || {};
      const result = {
        popularThisSeason: (data.popularThisSeason?.media || []).map(formatMedia).filter(Boolean),
        trendingNow: (data.trendingNow?.media || []).map(formatMedia).filter(Boolean),
        upcomingNextSeason: (data.upcomingNextSeason?.media || []).map(formatMedia).filter(Boolean)
      };
      this.cache.set(cacheKey, { data: result, timestamp: Date.now() });
      return result;
    } catch (err) {
      console.error('[LunarX] getTrending error:', err.message);
      return { popularThisSeason: [], trendingNow: [], upcomingNextSeason: [] };
    }
  }

  // Search anime catalog via AniList GraphQL
  async search(queryText, limit = 12) {
    if (!queryText || !queryText.trim()) return [];

    const gqlQuery = `
      query ($search: String, $perPage: Int) {
        Page(page: 1, perPage: $perPage) {
          media(search: $search, type: ANIME, sort: POPULARITY_DESC) {
            id
            title {
              english
              romaji
              userPreferred
            }
            coverImage {
              large
              extraLarge
            }
            bannerImage
            episodes
            averageScore
            genres
            description(asHtml: false)
            seasonYear
            status
          }
        }
      }
    `;

    return new Promise((resolve) => {
      const postData = JSON.stringify({ query: gqlQuery, variables: { search: queryText.trim(), perPage: limit } });
      const req = https.request('https://graphql.anilist.co', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          try {
            const json = JSON.parse(body);
            const mediaList = json.data?.Page?.media || [];
            const results = mediaList.map(m => ({
              anilistId: m.id,
              title: m.title?.english || m.title?.romaji || m.title?.userPreferred || 'Untitled Anime',
              romajiTitle: m.title?.romaji,
              englishTitle: m.title?.english,
              poster: m.coverImage?.extraLarge || m.coverImage?.large,
              banner: m.bannerImage,
              episodes: m.episodes || 0,
              rating: m.averageScore ? (m.averageScore / 10).toFixed(1) : '8.5',
              genres: m.genres || [],
              year: m.seasonYear || null,
              description: this.cleanDescription(m.description),
              isLunar: true
            }));
            resolve(results);
          } catch (e) {
            resolve([]);
          }
        });
      });

      req.on('error', () => resolve([]));
      req.setTimeout(8000, () => {
        req.destroy();
        resolve([]);
      });
      req.write(postData);
      req.end();
    });
  }

  // Advanced Browse Anime catalog with filters (search, genre, tag, format, season, year, status, sort, page, perPage)
  async browse({ search, genre, tag, format, season, year, status, sort = 'TRENDING_DESC', page = 1, perPage = 20 } = {}) {
    const cacheKey = `browse:${JSON.stringify({ search, genre, tag, format, season, year, status, sort, page, perPage })}`;
    const cached = this.cache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < this.cacheTTL)) {
      return cached.data;
    }

    // Map non-standard AniList genre queries to AniList tags
    const ANILIST_TAG_MAP = {
      'crime': 'Crime',
      'historical': 'Historical',
      'political': 'Politics',
      'politics': 'Politics',
      'kids': 'Kids',
      'kids & family': 'Kids'
    };

    let activeGenre = (genre && genre !== 'all' && genre !== 'All') ? genre.trim() : null;
    let activeTag = (tag && tag !== 'all' && tag !== 'All') ? tag.trim() : null;

    if (activeGenre) {
      const gLower = activeGenre.toLowerCase();
      if (ANILIST_TAG_MAP[gLower]) {
        activeTag = ANILIST_TAG_MAP[gLower];
        activeGenre = null;
      } else if (gLower === 'animation') {
        // Animation is universal across all anime in AniList
        activeGenre = null;
      }
    }

    const gqlQuery = `
      query ($page: Int, $perPage: Int, $search: String, $genre: String, $tag: String, $format: MediaFormat, $season: MediaSeason, $seasonYear: Int, $status: MediaStatus, $sort: [MediaSort]) {
        Page(page: $page, perPage: $perPage) {
          pageInfo {
            total
            perPage
            currentPage
            lastPage
            hasNextPage
          }
          media(search: $search, genre: $genre, tag: $tag, format: $format, season: $season, seasonYear: $seasonYear, status: $status, sort: $sort, type: ANIME) {
            id
            title {
              english
              romaji
              userPreferred
            }
            coverImage {
              large
              extraLarge
            }
            bannerImage
            format
            episodes
            averageScore
            genres
            seasonYear
            season
            status
            description(asHtml: false)
          }
        }
      }
    `;

    const variables = {
      page: parseInt(page, 10) || 1,
      perPage: parseInt(perPage, 10) || 20,
      sort: Array.isArray(sort) ? sort : [sort]
    };
    if (search && search.trim()) variables.search = search.trim();
    if (activeGenre) variables.genre = activeGenre;
    if (activeTag) variables.tag = activeTag;
    if (format && format !== 'all' && format !== 'All') variables.format = format;
    if (season && season !== 'all' && season !== 'All') variables.season = season.toUpperCase();
    if (year && parseInt(year, 10)) variables.seasonYear = parseInt(year, 10);
    if (status && status !== 'all' && status !== 'All') variables.status = status.toUpperCase();

    return new Promise((resolve) => {
      const postData = JSON.stringify({ query: gqlQuery, variables });
      const req = https.request('https://graphql.anilist.co', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          try {
            const json = JSON.parse(body);
            const pageData = json.data?.Page;
            const mediaList = pageData?.media || [];
            const results = {
              pageInfo: pageData?.pageInfo || { currentPage: page, hasNextPage: false },
              media: mediaList.map(m => ({
                id: `lunar-${m.id}`,
                anilistId: m.id,
                title: m.title?.english || m.title?.romaji || m.title?.userPreferred || 'Untitled Anime',
                romajiTitle: m.title?.romaji,
                englishTitle: m.title?.english,
                poster: m.coverImage?.extraLarge || m.coverImage?.large,
                banner: m.bannerImage,
                format: m.format,
                episodes: m.episodes || 0,
                rating: m.averageScore ? (m.averageScore / 10).toFixed(1) : '8.5',
                genres: m.genres || [],
                year: m.seasonYear || null,
                season: m.season,
                status: m.status,
                description: this.cleanDescription(m.description),
                isLunar: true
              }))
            };
            this.cache.set(cacheKey, { data: results, timestamp: Date.now() });
            resolve(results);
          } catch (e) {
            resolve({ pageInfo: { currentPage: page, hasNextPage: false }, media: [] });
          }
        });
      });

      req.on('error', () => resolve({ pageInfo: { currentPage: page, hasNextPage: false }, media: [] }));
      req.setTimeout(10000, () => {
        req.destroy();
        resolve({ pageInfo: { currentPage: page, hasNextPage: false }, media: [] });
      });
      req.write(postData);
      req.end();
    });
  }

  // AniList GraphQL media fallback helper
  async getAniListMedia(id) {
    const gqlQuery = `query ($id: Int) {
      Media(id: $id) {
        id
        idMal
        title { english romaji userPreferred }
        coverImage { extraLarge large }
        bannerImage
        episodes
        averageScore
        genres
        description(asHtml: false)
        seasonYear
        season
        status
        relations {
          edges {
            relationType
            node {
              id
              title { english romaji userPreferred }
              format
              status
              seasonYear
              episodes
              coverImage { extraLarge large }
              bannerImage
            }
          }
        }
      }
    }`;
    return new Promise((resolve) => {
      const postData = JSON.stringify({ query: gqlQuery, variables: { id } });
      const req = https.request('https://graphql.anilist.co', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          try {
            const json = JSON.parse(body);
            const m = json.data?.Media;
            if (!m) return resolve(null);
            const title = m.title?.english || m.title?.romaji || m.title?.userPreferred || 'Untitled Anime';
            const poster = m.coverImage?.extraLarge || m.coverImage?.large || null;
            const banner = m.bannerImage || poster;

            const edges = m.relations?.edges || [];
            const relatedSeasons = edges
              .filter(e => ['PREQUEL', 'SEQUEL', 'PARENT', 'SIDE_STORY'].includes(e.relationType) && e.node)
              .map((e, idx) => {
                const node = e.node;
                const p = node.coverImage?.extraLarge || node.coverImage?.large || null;
                const b = node.bannerImage || p;
                return {
                  id: `lunar-${node.id}`,
                  anilistId: node.id,
                  title: node.title?.english || node.title?.romaji || node.title?.userPreferred || `Season ${idx + 1}`,
                  englishTitle: node.title?.english,
                  romajiTitle: node.title?.romaji,
                  seasonNumber: idx + 1,
                  type: node.format || 'TV',
                  relation: e.relationType,
                  year: node.seasonYear || null,
                  episodes: node.episodes || 0,
                  poster: p,
                  banner: b,
                  isCurrent: node.id === id,
                  isLunar: true
                };
              });

            if (!relatedSeasons.some(s => s.anilistId === id)) {
              relatedSeasons.push({
                id: `lunar-${id}`,
                anilistId: id,
                title: title,
                englishTitle: m.title?.english,
                romajiTitle: m.title?.romaji,
                seasonNumber: relatedSeasons.length + 1,
                type: 'TV',
                relation: 'Current',
                year: m.seasonYear || null,
                episodes: m.episodes || 0,
                poster: poster,
                banner: banner,
                isCurrent: true,
                isLunar: true
              });
            }

            if (m.id && m.idMal) {
              this.malIdCache.set(m.id, m.idMal);
            }

            resolve({
              anilistId: m.id,
              malId: m.idMal || null,
              title: title,
              englishTitle: m.title?.english,
              romajiTitle: m.title?.romaji,
              description: this.cleanDescription(m.description || ''),
              rating: m.averageScore ? (m.averageScore / 10).toFixed(1) : '8.5',
              year: m.seasonYear || null,
              season: m.season,
              genres: m.genres || [],
              studios: [],
              status: m.status,
              episodeCount: m.episodes || 0,
              poster: poster,
              banner: banner,
              artworks: {
                posters: poster ? [poster] : [],
                banners: banner ? [banner] : [],
                fanarts: [],
                logos: []
              },
              seasons: relatedSeasons,
              relations: edges.map(e => ({
                id: `lunar-${e.node.id}`,
                anilistId: e.node.id,
                relationType: e.relationType,
                title: e.node.title?.english || e.node.title?.romaji || e.node.title?.userPreferred,
                poster: e.node.coverImage?.large,
                isLunar: true
              })),
              isLunar: true
            });
          } catch (e) {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(8000, () => { req.destroy(); resolve(null); });
      req.write(postData);
      req.end();
    });
  }

  // Get full show metadata, artworks (posters, banners, fanarts, logos)
  async getInfo(anilistId) {
    const id = parseInt(anilistId, 10);
    if (!id) throw new Error('Invalid anilistId');

    let res = null;
    try {
      res = await this.get(`/api/anidb/info?anilistId=${id}`);
    } catch (e) {
      // Fallback to AniList GraphQL below
    }

    if (res && (res.englishTitle || res.romajiTitle)) {
      const artworks = res.artworks || [];
      const posters = artworks.filter(a => a.type === 'Poster').map(a => a.url);
      const banners = artworks.filter(a => a.type === 'Banner').map(a => a.url);
      const fanarts = artworks.filter(a => a.type === 'Fanart').map(a => a.url);
      const logos = artworks.filter(a => a.type === 'Clearlogo').map(a => a.url);

      const primaryPoster = posters[0] || res.coverImage || (res.coverImages && res.coverImages[0]) || null;
      const primaryBanner = banners[0] || fanarts[0] || res.bannerUrl || res.bannerImage || res.backdropUrl || primaryPoster;

      // Parse all seasons and franchise entries
      const rawSeasons = Array.isArray(res.seasons) ? res.seasons : [];
      let seasons = rawSeasons.map((s, idx) => {
        const sid = s.anilistId || s.id;
        const posterUrl = s.coverImage?.extraLarge || s.coverImage?.large || s.image || s.poster || null;
        const bannerUrl = s.bannerImage || s.backdropUrl || null;
        return {
          id: `lunar-${sid}`,
          anilistId: sid,
          title: s.titleEnglish || s.title || s.titleRomaji || `Season ${idx + 1}`,
          englishTitle: s.titleEnglish || s.title,
          romajiTitle: s.titleRomaji || s.title,
          seasonNumber: idx + 1,
          type: s.type || 'TV',
          relation: s.relation || null,
          year: s.year || s.seasonYear || null,
          rating: s.rating || (s.averageScore ? (s.averageScore / 10).toFixed(1) : null),
          episodes: s.episodes || s.episodeCount || 0,
          poster: posterUrl,
          banner: bannerUrl,
          isCurrent: sid === id,
          isLunar: true
        };
      });

      // If no seasons array but relations exist, extract prequels & sequels
      if (seasons.length === 0 && Array.isArray(res.relations) && res.relations.length > 0) {
        const relatedMedia = res.relations.filter(r => ['PREQUEL', 'SEQUEL', 'PARENT', 'SIDE_STORY', 'Prequel', 'Sequel'].includes(r.relationType || r.relation));
        seasons = relatedMedia.map((r, idx) => ({
          id: `lunar-${r.anilistId || r.id}`,
          anilistId: r.anilistId || r.id,
          title: r.titleEnglish || r.title || r.titleRomaji,
          englishTitle: r.titleEnglish || r.title,
          romajiTitle: r.titleRomaji || r.title,
          seasonNumber: idx + 1,
          type: r.type || 'TV',
          relation: r.relationType || r.relation,
          year: r.year || null,
          rating: r.rating || (r.averageScore ? (r.averageScore / 10).toFixed(1) : null),
          episodes: r.episodes || 0,
          poster: r.coverImage?.large || r.image || null,
          banner: r.bannerImage || r.backdropUrl || null,
          isCurrent: (r.anilistId || r.id) === id,
          isLunar: true
        }));
      }

      // If current show is not in seasons list, include it
      if (seasons.length > 0 && !seasons.some(s => s.anilistId === id)) {
        seasons.push({
          id: `lunar-${id}`,
          anilistId: id,
          title: res.englishTitle || res.romajiTitle || 'Current Season',
          englishTitle: res.englishTitle,
          romajiTitle: res.romajiTitle,
          seasonNumber: seasons.length + 1,
          type: 'TV',
          relation: 'Current',
          year: res.seasonYear || res.year || null,
          rating: res.averageScore ? (res.averageScore / 10).toFixed(1) : '8.8',
          episodes: res.totalEpisodes || res.episodeCount || 0,
          poster: primaryPoster,
          banner: primaryBanner,
          isCurrent: true,
          isLunar: true
        });
      }

      return {
        anilistId: id,
        title: res.englishTitle || res.romajiTitle || 'Untitled Anime',
        englishTitle: res.englishTitle,
        romajiTitle: res.romajiTitle,
        description: this.cleanDescription(res.synopsis || res.description || ''),
        rating: res.averageScore ? (res.averageScore / 10).toFixed(1) : (res.rating || '8.8'),
        year: res.seasonYear || res.year || null,
        season: res.season,
        genres: res.genres || [],
        studios: res.studios || res.altStudios || [],
        status: res.status,
        episodeCount: res.totalEpisodes || res.episodeCount || (Array.isArray(res.episodes) ? res.episodes.length : 0),
        poster: primaryPoster,
        banner: primaryBanner,
        artworks: { posters, banners, fanarts, logos },
        seasons: seasons,
        relations: res.relations || [],
        trailerId: res.trailerId || null,
        thetvdbId: res.thetvdbId || null,
        malId: res.malId || null,
        imdbId: res.imdbId || null,
        isLunar: true
      };
    }

    // Resilient fallback to AniList GraphQL
    try {
      const gqlRes = await this.getAniListMedia(id);
      if (gqlRes) return gqlRes;
    } catch (e) { }

    return {
      anilistId: id,
      title: 'Anime Show',
      description: '',
      rating: '8.5',
      year: null,
      genres: [],
      poster: null,
      banner: null,
      artworks: { posters: [], banners: [], fanarts: [], logos: [] },
      isLunar: true
    };
  }

  // Get episode catalog with thumbnails, titles, synopsis
  async getEpisodes(anilistId) {
    const id = parseInt(anilistId, 10);
    if (!id) throw new Error('Invalid anilistId');

    try {
      const res = await this.get(`/api/animes/v2/vermillion/episodes?id=${id}`);
      const rawEpisodes = Array.isArray(res.data) ? res.data : (Array.isArray(res) ? res : []);
      if (rawEpisodes.length > 0) {
        return rawEpisodes.map((ep, idx) => {
          const rawSubProviders = Array.isArray(ep.subProviders) ? ep.subProviders.map(p => typeof p === 'object' ? p.id : p) : ['zuna', '3rdprovider'];
          const rawDubProviders = Array.isArray(ep.dubProviders) ? ep.dubProviders.map(p => typeof p === 'object' ? p.id : p) : [];
          const dubProviders = rawDubProviders.includes('3rdprovider') ? rawDubProviders : ['3rdprovider', ...rawDubProviders];
          return {
            id: `lunar-${id}-${ep.number || (idx + 1)}`,
            anilistId: id,
            number: ep.number || (idx + 1),
            title: ep.title || `Episode ${ep.number || (idx + 1)}`,
            description: this.cleanDescription(ep.description || ''),
            airDate: ep.airDate || ep.airDateUtc || null,
            thumbnail: ep.thumbnail || ep.img || null,
            hasSub: ep.hasSub !== false,
            hasDub: ep.hasDub !== false && (!!ep.hasDub || dubProviders.length > 0),
            subProviders: rawSubProviders,
            dubProviders: dubProviders.length > 0 ? dubProviders : ['3rdprovider'],
            runtime: ep.runtime || ep.length || 24,
            isFiller: !!ep.isFiller,
            isLunar: true
          };
        });
      }
    } catch (err) {
      console.warn(`[LunarX] Episode list fetch failed for ${id}, using fallback:`, err.message);
    }

    // Check if the anime has not released yet
    try {
      const showInfo = await this.getInfo(id);
      if (showInfo && (showInfo.status === 'NOT_YET_RELEASED' || showInfo.episodeCount === 0)) {
        return [];
      }
    } catch (e) { }

    // Fallback: Generate basic episodes list so player can load and request stream
    return [
      {
        id: `lunar-${id}-1`,
        anilistId: id,
        number: 1,
        title: 'Episode 1',
        description: '',
        airDate: null,
        thumbnail: null,
        hasSub: true,
        hasDub: false,
        subProviders: ['zuna', '3rdprovider'],
        dubProviders: [],
        runtime: 24,
        isFiller: false,
        isLunar: true
      }
    ];
  }

  // Decode keys using dynamic LunarX module 817263 config (supports V2 SHA-256 stream cipher and legacy V1)
  decodeKeysWithConfig(e, cfg = this.decoderConfig) {
    if (!e || typeof e !== 'object' || !cfg) return null;
    const salt = cfg.salt || DEFAULT_DECODER_CONFIG.salt;
    const version = cfg.version || DEFAULT_DECODER_CONFIG.version;
    const magic = Array.isArray(cfg.magic) && cfg.magic.length === 3 ? cfg.magic : DEFAULT_DECODER_CONFIG.magic;

    for (const t of Object.keys(e)) {
      const val = e[t];
      if (typeof val !== 'string') continue;
      let r;
      try {
        r = Buffer.from(val.split('').reverse().join(''), 'base64').toString('binary');
      } catch {
        continue;
      }

      const mask = [];
      for (let i = 0; mask.length < r.length; i++) {
        const digest = crypto.createHash('sha256').update(`${salt}|${t}|${i}`).digest();
        for (let j = 0; j < 32 && mask.length < r.length; j++) {
          mask.push(digest[j]);
        }
      }

      let n = '';
      for (let i = 0; i < r.length; i++) {
        n += String.fromCharCode((r.charCodeAt(i) ^ mask[i]) & 255);
      }

      const o = n.split('|');
      if (o.length !== 6 || o[0] !== version) continue;
      const seed = parseInt(o[1], 16), a = parseInt(o[2], 16), b = parseInt(o[3], 16);
      if (isNaN(seed) || isNaN(a) || isNaN(b)) continue;
      const u = o[4];
      if (!u || u.length % 3 !== 0) continue;
      const prog = [];
      let badProg = false;
      for (let i = 0; i < u.length; i += 3) {
        const op = parseInt(u[i], 16), arg = parseInt(u.slice(i + 1, i + 3), 16);
        if (isNaN(op) || isNaN(arg) || op > 7) { badProg = true; break; }
        prog.push([op, arg]);
      }
      if (badProg) continue;
      const names = o[5].split('.').filter(Boolean);
      if (!names.length) continue;

      const hexStr = names.map(name => (typeof e[name] === 'string' ? e[name] : '')).join('');
      if (hexStr.length < 2 || hexStr.length % 2 !== 0) continue;

      const out = [];
      let s = seed & 255, prev = 0;
      let badHex = false;
      for (let i = 0; i < hexStr.length; i += 2) {
        const byte = parseInt(hexStr.slice(i, i + 2), 16);
        if (isNaN(byte)) { badHex = true; break; }
        s = (s * a + b) & 255;
        let v = (byte ^ prev) & 255;
        const idx = i / 2;
        for (let p = prog.length - 1; p >= 0; p--) {
          const [op, arg] = prog[p];
          if (op === 0) v ^= arg;
          else if (op === 1) v -= arg;
          else if (op === 2) {
            const shift = (arg & 7) || 1;
            v = ((v & 255) >>> shift | (v & 255) << (8 - shift)) & 255;
          } else if (op === 3) v = ((15 & v) << 4 | (255 & v) >>> 4);
          else if (op === 4) v ^= s;
          else if (op === 5) v ^= ((idx * (1 | arg) + arg) & 255);
          else if (op === 6) v = ~v;
          else v = arg - v;
          v &= 255;
        }
        out.push(v);
        prev = byte;
      }

      if (badHex || out.length < 7) continue;
      if (out[0] !== magic[0] || out[1] !== magic[1] || out[2] !== magic[2]) continue;
      const len1 = (out[3] << 8) | out[4], len2 = (out[5] << 8) | out[6];
      if (len1 <= 0 || len2 <= 0 || 7 + len1 + len2 > out.length) continue;
      let axis = '', pitch = '';
      for (let i = 0; i < len1; i++) axis += String.fromCharCode(out[7 + i]);
      for (let i = 0; i < len2; i++) pitch += String.fromCharCode(out[7 + len1 + i]);
      return [axis, pitch];
    }
    return null;
  }

  // Legacy V1 decoder fallback (module 817263 v3)
  decodeKeysV1(e) {
    if (!e || typeof e !== 'object') return null;
    for (let t of Object.keys(e)) {
      if (typeof e[t] !== 'string') continue;
      let r = (function (e, t) {
        let r;
        try {
          r = Buffer.from(t.split('').reverse().join(''), 'base64').toString('binary');
        } catch {
          return null;
        }
        let l = (function (e) {
          let t = 0;
          for (let r = 0; r < e.length; r++) t = 31 * t + e.charCodeAt(r) & 255;
          return t;
        })(e);
        let n = '';
        for (let e = 0; e < r.length; e++) n += String.fromCharCode((r.charCodeAt(e) ^ l + 37 * e & 255) & 255);
        let o = n.split('|');
        if (6 !== o.length || '3' !== o[0]) return null;
        let i = parseInt(o[1], 16), a = parseInt(o[2], 16), f = parseInt(o[3], 16);
        if (isNaN(i) || isNaN(a) || isNaN(f)) return null;
        let u = o[4];
        if (u.length % 3 !== 0 || 0 === u.length) return null;
        let c = [];
        for (let e = 0; e < u.length; e += 3) {
          let t = parseInt(u[e], 16), r = parseInt(u.slice(e + 1, e + 3), 16);
          if (isNaN(t) || isNaN(r) || t > 7) return null;
          c.push([t, r]);
        }
        let h = o[5].split('.').filter(Boolean);
        return h.length ? { seed: i, a, b: f, prog: c, names: h } : null;
      })(t, e[t]);

      if (!r) continue;

      let l = (function (e, t) {
        let r = e.names.map(e => t[e] || '').join('');
        if (r.length < 2 || r.length % 2 !== 0) return null;
        let l = [], n = 255 & e.seed, o = 0;
        for (let t = 0; t < r.length; t += 2) {
          let i = parseInt(r.slice(t, t + 2), 16);
          if (isNaN(i)) return null;
          n = n * e.a + e.b & 255;
          l.push((function (e, t, r, l) {
            let n = 255 & e;
            for (let e = l.length - 1; e >= 0; e--) {
              let a = l[e][0], f = l[e][1];
              if (0 === a) n ^= f;
              else if (1 === a) n -= f;
              else if (2 === a) {
                var o, i;
                n = ((o = 255 & n) >>> (i = 7 & f || 1) | o << 8 - i) & 255;
              } else if (3 === a) n = (15 & n) << 4 | (255 & n) >>> 4;
              else if (4 === a) n ^= r;
              else if (5 === a) n ^= (t * (1 | f) + f & 255);
              else if (6 === a) n = ~n;
              else n = f - n;
              n &= 255;
            }
            return n;
          })(i ^ o, t / 2, n, e.prog));
          o = i;
        }
        return l;
      })(r, e);

      if (!l || l.length < 7) continue;
      if (167 !== l[0] || 62 !== l[1] || 145 !== l[2]) continue;
      let n = l[3] << 8 | l[4], o = l[5] << 8 | l[6];
      if (n <= 0 || o <= 0 || 7 + n + o > l.length) continue;
      let i = '', a = '';
      for (let e = 0; e < n; e++) i += String.fromCharCode(l[7 + e]);
      for (let e = 0; e < o; e++) a += String.fromCharCode(l[7 + n + e]);
      return [i, a];
    }
    return null;
  }

  decodeKeys(e) {
    return this.decodeKeysWithConfig(e, this.decoderConfig) || this.decodeKeysV1(e);
  }

  slugify(text) {
    if (!text) return '';
    return text.toLowerCase()
      .replace(/[^\w\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .trim();
  }

  // Fetch text (HTML/JS) over HTTP(S) with gzip/deflate decompression and redirect handling
  fetchTextUrl(targetUrl, timeoutMs = 8000, redirectsLeft = 3) {
    return new Promise((resolve, reject) => {
      try {
        const client = targetUrl.startsWith('http://') ? http : https;
        const req = client.get(targetUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Encoding': 'gzip, deflate',
            'Accept-Language': 'en-US,en;q=0.9'
          }
        }, (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
            const nextUrl = res.headers.location.startsWith('http')
              ? res.headers.location
              : new URL(res.headers.location, targetUrl).href;
            res.resume();
            return resolve(this.fetchTextUrl(nextUrl, timeoutMs, redirectsLeft - 1));
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            return reject(new Error(`HTTP ${res.statusCode} for ${targetUrl}`));
          }
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            const enc = String(res.headers['content-encoding'] || '').toLowerCase();
            try {
              if (enc.includes('gzip')) return resolve(zlib.gunzipSync(buf).toString('utf8'));
              if (enc.includes('deflate')) return resolve(zlib.inflateSync(buf).toString('utf8'));
              resolve(buf.toString('utf8'));
            } catch (decErr) {
              resolve(buf.toString('utf8'));
            }
          });
        });
        req.on('error', reject);
        req.setTimeout(timeoutMs, () => {
          req.destroy();
          reject(new Error(`Request timeout for ${targetUrl}`));
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  // Extract candidate RSC component payload objects from Next.js HTML
  extractRscPayloadsFromHtml(html) {
    if (!html) return [];
    const unescaped = html.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const seen = new Set();
    const results = [];
    const addCandidate = (rawJson) => {
      if (!rawJson || seen.has(rawJson)) return;
      seen.add(rawJson);
      try {
        const obj = JSON.parse(rawJson);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          results.push(obj);
        }
      } catch (e) { }
    };

    const rscRegex = /\["\$","\$L[a-zA-Z0-9]+","[^"]*",(\{.*?\})\]/g;
    let match;
    while ((match = rscRegex.exec(unescaped)) !== null) addCandidate(match[1]);

    const rscNullRegex = /\["\$","\$L[a-zA-Z0-9]+",null,(\{.*?\})\]/g;
    while ((match = rscNullRegex.exec(unescaped)) !== null) addCandidate(match[1]);

    const jsonRegex = /\{("[a-zA-Z0-9_-]+":\s*(?:"[^"]*"|\d+|true|false|null)(?:,\s*"[a-zA-Z0-9_-]+":\s*(?:"[^"]*"|\d+|true|false|null))*)\}/g;
    while ((match = jsonRegex.exec(unescaped)) !== null) addCandidate(match[0]);

    const anyObjRegex = /\{([^{}]{100,5000})\}/g;
    while ((match = anyObjRegex.exec(unescaped)) !== null) addCandidate(match[0]);

    return results;
  }

  // Extract keys dynamically from watch page HTML using multiple resilient strategies
  extractKeysFromHtml(html) {
    const payloads = this.extractRscPayloadsFromHtml(html);
    for (const payload of payloads) {
      const k = this.decodeKeys(payload);
      if (k && k[0] && k[1]) return k;
    }
    return null;
  }

  // Fetch and filter Next.js static chunks relevant to key-decoding or stream blending
  async fetchMatchingChunksFromHtml(html, baseOrigin = 'https://lunarx.cz', stopOnDecoderAndBlend = true) {
    if (!html) return [];
    const chunkPaths = [...new Set(html.match(/\/_next\/static\/chunks\/[a-zA-Z0-9._-]+\.js/g) || [])];
    if (!chunkPaths.length) return [];

    const origin = baseOrigin.replace(/\/$/, '');
    const matchedChunks = [];
    const batchSize = 10;
    for (let i = 0; i < Math.min(chunkPaths.length, 60); i += batchSize) {
      const batch = chunkPaths.slice(i, i + batchSize);
      const fetched = await Promise.all(batch.map(async (p) => {
        try {
          const code = await this.fetchTextUrl(`${origin}${p}`, 4000);
          if (code && ((code.includes('reverse().join') && code.includes('atob(')) || (code.includes('charCodeAt') && code.includes('\\x01')) || code.includes('\x01') || (code.includes('&255') && code.includes('SHA256')))) {
            return { path: p, code };
          }
        } catch (e) { }
        return null;
      }));
      for (const item of fetched) {
        if (item) matchedChunks.push(item);
      }
      if (stopOnDecoderAndBlend) {
        const hasDecoder = matchedChunks.some(c => c.code.includes('reverse().join') && c.code.includes('atob('));
        const hasBlend = matchedChunks.some(c => c.code.includes('\\x01') || c.code.includes('\x01'));
        if (hasDecoder && hasBlend) break;
      }
    }
    return matchedChunks;
  }

  // Execute LunarX's obfuscated key-decoder chunk inside an isolated Node VM sandbox
  // when Next.js deploys obfuscate salt/version/magic constants dynamically.
  async extractKeysViaChunkVm(html, baseOrigin = 'https://lunarx.cz', preloadedChunks = null) {
    if (!html) return null;
    try {
      const rscObjs = this.extractRscPayloadsFromHtml(html).filter(obj => Object.keys(obj).length >= 4);
      if (!rscObjs.length) return null;

      const origin = baseOrigin.replace(/\/$/, '');
      const matchedChunks = Array.isArray(preloadedChunks)
        ? preloadedChunks
        : await this.fetchMatchingChunksFromHtml(html, origin);
      if (!matchedChunks.length) return null;

      // Sync blend parameters if blend chunk is present
      for (const ch of matchedChunks) {
        const blendMatch = (ch.code || '').match(/\[[a-zA-Z_$][\w$]*%32\]\^(\d+)\*[a-zA-Z_$][\w$]*\+(\d+)&255/);
        if (blendMatch) {
          const mul = parseInt(blendMatch[1], 10);
          const add = parseInt(blendMatch[2], 10);
          if (!isNaN(mul) && !isNaN(add)) {
            this.decoderConfig = { ...this.decoderConfig, blendMul: mul, blendAdd: add };
          }
        }
      }

      const decoderChunks = matchedChunks.filter(ch => ch.code.includes('reverse().join') && ch.code.includes('atob('));
      for (const ch of decoderChunks) {
        try {
          const sandbox = {
            Math, Object, Array, String, Number, Boolean, RegExp, JSON, Error, TypeError,
            Uint32Array, Uint8Array, Int32Array, Map, Set, Promise, Date,
            parseInt, parseFloat, isNaN, isFinite, decodeURIComponent, encodeURIComponent,
            atob: (s) => Buffer.from(s, 'base64').toString('binary'),
            btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
            setTimeout: () => 0,
            clearTimeout: () => { },
            setInterval: () => 0,
            clearInterval: () => { },
            document: { currentScript: null, createElement: () => ({}), getElementById: () => null },
            navigator: { userAgent: 'Mozilla/5.0' },
            location: { href: `${origin}/anime/one-piece/1/1`, origin, hostname: new URL(origin).hostname, protocol: 'https:' },
            localStorage: { getItem: () => null, setItem: () => { }, removeItem: () => { } },
            sessionStorage: { getItem: () => null, setItem: () => { }, removeItem: () => { } },
            globalThis: { TURBOPACK: [] },
            console: { log: () => { }, warn: () => { }, error: () => { } }
          };
          sandbox.window = sandbox;
          sandbox.self = sandbox;
          sandbox.globalThis.window = sandbox;
          sandbox.globalThis.self = sandbox;

          vm.createContext(sandbox);
          vm.runInContext(ch.code, sandbox, { timeout: 2000 });

          const tp = sandbox.globalThis.TURBOPACK;
          let targetModFn = null;
          for (const entry of tp) {
            if (!Array.isArray(entry)) continue;
            for (let j = 1; j < entry.length; j += 2) {
              if (typeof entry[j + 1] === 'function' && entry[j + 1].toString().includes('reverse().join')) {
                targetModFn = entry[j + 1];
                break;
              }
            }
            if (targetModFn) break;
          }
          if (!targetModFn) continue;

          for (const obj of rscObjs) {
            let effectFn = null;
            const capturedList = [];
            const capturedMap = {};
            const mockRequire = {
              i() {
                return new Proxy({}, {
                  get(_, prop) {
                    if (prop === 'useEffect') return (fn) => { effectFn = fn; };
                    if (prop === 'S') return () => false;
                    if (prop === 'l') {
                      return (slot, val) => {
                        if (typeof val === 'string' && val.length >= 16) {
                          capturedMap[String(slot)] = val;
                          capturedList.push(val);
                        }
                      };
                    }
                    if (prop === 'A') return () => { };
                    if (prop === 'e') return '__SLOT_AXIS__';
                    if (prop === 'Z') return '__SLOT_PITCH__';
                    if (prop === 'default') {
                      return (str) => {
                        const digest = crypto.createHash('sha256').update(String(str)).digest();
                        const words = [];
                        for (let k = 0; k < 32; k += 4) words.push(digest.readInt32BE(k));
                        return { words, sigBytes: 32 };
                      };
                    }
                    return () => { };
                  }
                });
              },
              s(arr) {
                if (!Array.isArray(arr)) return;
                for (let k = 0; k < arr.length; k += 3) {
                  if (typeof arr[k + 2] === 'function') {
                    try { arr[k + 2](obj); } catch (e) { }
                  }
                }
              }
            };

            try {
              targetModFn(mockRequire);
              if (typeof effectFn === 'function') effectFn();
              const axis = capturedMap['__SLOT_AXIS__'] || capturedMap['0'] || capturedList[0];
              const pitch = capturedMap['__SLOT_PITCH__'] || capturedMap['1'] || capturedList[1];
              if (axis && pitch && axis !== pitch) {
                return [axis, pitch];
              }
            } catch (e) { }
          }
        } catch (vmErr) {
          console.warn('[LunarX] VM chunk key extraction warning:', vmErr.message);
        }
      }
    } catch (err) {
      console.warn('[LunarX] Chunk VM key extraction error:', err.message);
    }
    return null;
  }

  // Self-healing bundle inspector: when LunarX rotates obfuscation constants in a Next.js deploy,
  // automatically fetch its static JS chunks and extract the updated salt, version, magic header, and blend parameters.
  async syncDecoderConfigFromHtml(html, baseOrigin = 'https://lunarx.cz', preloadedChunks = null) {
    if (!html) return null;
    try {
      const matchedChunks = Array.isArray(preloadedChunks)
        ? preloadedChunks
        : await this.fetchMatchingChunksFromHtml(html, baseOrigin);
      if (matchedChunks.length === 0) return null;

      const updatedCfg = { ...this.decoderConfig };
      let changed = false;

      for (const ch of matchedChunks) {
        const code = ch.code || '';
        // 1. Key-decoder module (817263): contains atob(...split("").reverse().join("")), salt|"...", 6!==...||"ver"!==, and "a,b,c" magic bytes
        if (code.includes('reverse().join') && code.includes('atob(')) {
          const saltMatch = code.match(/["']([a-f0-9]{16,64})\|["']\s*\+/i);
          const verMatch = code.match(/6!==[a-zA-Z_$][\w$]*\.length\|\|["']([^"']+)["']!==/);
          const magicMatches = [...code.matchAll(/["'](\d{1,3},\d{1,3},\d{1,3})["']/g)];
          if (saltMatch && verMatch && magicMatches.length > 0) {
            const firstMagic = magicMatches[0][1].split(',').map(Number);
            if (firstMagic.length === 3 && firstMagic.every(n => !isNaN(n) && n >= 0 && n <= 255)) {
              updatedCfg.salt = saltMatch[1];
              updatedCfg.version = verMatch[1];
              updatedCfg.magic = firstMagic;
              changed = true;
            }
          }
        }
        // 2. Blend module (148453): contains SHA256(e+"\x01"+t) and ^mul*idx+add&255
        if (code.includes('\\x01') || code.includes('\x01') || code.includes('SHA256')) {
          const blendMatch = code.match(/\[[a-zA-Z_$][\w$]*%32\]\^(\d+)\*[a-zA-Z_$][\w$]*\+(\d+)&255/);
          if (blendMatch) {
            const mul = parseInt(blendMatch[1], 10);
            const add = parseInt(blendMatch[2], 10);
            if (!isNaN(mul) && !isNaN(add)) {
              updatedCfg.blendMul = mul;
              updatedCfg.blendAdd = add;
              changed = true;
            }
          }
        }
      }

      if (changed) {
        const actuallyChanged = JSON.stringify(updatedCfg) !== JSON.stringify(this.decoderConfig);
        this.decoderConfig = updatedCfg;
        if (actuallyChanged) {
          console.log('[LunarX] Auto-synced updated cipher decoder config from live Next.js chunks:', JSON.stringify(updatedCfg));
        }
        return updatedCfg;
      }
    } catch (err) {
      console.warn('[LunarX] Dynamic chunk config sync failed:', err.message);
    }
    return null;
  }

  // Universal non-blocking HTML fetcher with native HTTP(S) first and async subprocess fallbacks
  async fetchHtml(targetUrl, _depth = 0) {
    if (_depth > 3) return '';
    const isValidLunarHtml = (body) =>
      body &&
      !body.includes('Just a moment...') &&
      (body.includes('$L') || body.includes('self.__next_f'));

    // Engine 1: Fast native Node HTTPS/HTTP fetch with gzip/deflate support
    try {
      const html = await this.fetchTextUrl(targetUrl, 8000, 3);
      if (isValidLunarHtml(html)) {
        return html;
      }
    } catch (e) { }

    // Engine 2: Non-blocking Python requests fallback
    try {
      const pyScript = `
import requests, sys
headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9'
}
try:
    r = requests.get(sys.argv[1], headers=headers, timeout=8, allow_redirects=True)
    if r.status_code == 200:
        sys.stdout.write(r.text)
except Exception:
    pass
`;
      const pyBin = process.platform === 'win32' ? 'python' : 'python3';
      const { stdout: output } = await execFileAsync(pyBin, ['-c', pyScript, targetUrl], {
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        timeout: 9000
      });
      if (isValidLunarHtml(output)) {
        return output;
      }
    } catch (pyErr) { }

    // Engine 3: Non-blocking curl fallback
    try {
      const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
      const cmd = [
        '-s', '-L', '--compressed',
        '-H', 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        '-H', 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        '-H', 'Accept-Language: en-US,en;q=0.9',
        targetUrl
      ];
      const { stdout: output } = await execFileAsync(curlBin, cmd, {
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        timeout: 9000
      });
      if (isValidLunarHtml(output)) {
        return output;
      }
    } catch (curlErr) { }

    return '';
  }

  // Obtain live decryption keys with automatic multi-domain, multi-slug, and self-healing chunk/VM fallback
  async getDecryptionKeys(anilistId, forceRefresh = false) {
    // 1. Check cached session keys (valid for 15 minutes unless forceRefresh requested)
    if (!forceRefresh && this.globalKeys && (Date.now() - this.globalKeys.timestamp < 15 * 60 * 1000)) {
      return [this.globalKeys.axis, this.globalKeys.pitch];
    }

    // Back off after failed refresh attempts to avoid hammering upstream pages and freezing responses
    if (!forceRefresh && this._lastFailedKeyRefreshAt && (Date.now() - this._lastFailedKeyRefreshAt < this._keyRefreshCooldownMs)) {
      return [this.axis, this.pitch];
    }

    // Deduplicate concurrent key refreshes across simultaneous player requests
    if (this._keyRefreshPromise) {
      return this._keyRefreshPromise;
    }

    this._keyRefreshPromise = (async () => {
      try {
        const candidateSlugs = [];
        if (anilistId) {
          try {
            const info = await this.getInfo(anilistId);
            if (info?.romajiTitle) candidateSlugs.push(this.slugify(info.romajiTitle));
            if (info?.englishTitle) candidateSlugs.push(this.slugify(info.englishTitle));
            if (info?.title) candidateSlugs.push(this.slugify(info.title));
          } catch (err) { }
        }

        const stableSlugs = [
          'one-piece',
          'solo-leveling',
          'jujutsu-kaisen',
          'naruto'
        ];

        // Prioritize primary show slug first, then proven stable slugs (one-piece works reliably on lunarx.cz)
        const allSlugs = [...new Set([...candidateSlugs.slice(0, 1), ...stableSlugs].filter(Boolean))];
        const origins = Array.isArray(this.siteOrigins) && this.siteOrigins.length
          ? this.siteOrigins
          : ['https://lunarx.cz', 'https://lunarx.to'];

        let chunkSyncedOnce = false;

        for (const origin of origins) {
          for (const slug of allSlugs) {
            const url = `${origin}/anime/${slug}/1/1`;
            try {
              const html = await this.fetchHtml(url);
              if (html) {
                let keys = this.extractKeysFromHtml(html);
                if ((!keys || !keys[0] || !keys[1]) && !chunkSyncedOnce) {
                  chunkSyncedOnce = true;
                  const preloadedChunks = await this.fetchMatchingChunksFromHtml(html, origin);
                  const newCfg = await this.syncDecoderConfigFromHtml(html, origin, preloadedChunks);
                  if (newCfg) {
                    keys = this.extractKeysFromHtml(html);
                  }
                  if (!keys || !keys[0] || !keys[1]) {
                    keys = await this.extractKeysViaChunkVm(html, origin, preloadedChunks);
                  }
                }
                if (keys && keys[0] && keys[1]) {
                  console.log(`[LunarX] Extracted live cipher keys via ${origin} slug "${slug}"`);
                  this._lastFailedKeyRefreshAt = 0;
                  this.globalKeys = { axis: keys[0], pitch: keys[1], timestamp: Date.now() };
                  this.axis = keys[0];
                  this.pitch = keys[1];
                  this.saveKeysToDisk(keys[0], keys[1], this.decoderConfig);
                  return keys;
                }
              }
            } catch (slugErr) {
              // Continue to next slug
            }
          }
        }

        // 4. Remote repository sync fallback (never overwrite newer live keys with older repo keys)
        try {
          console.log('[LunarX] Fetching verified cipher keys from remote repository...');
          const remoteRaw = await new Promise((resolve) => {
            const bustUrl = `https://raw.githubusercontent.com/Web-Master-pro-max/vdstreamingst/main/backend/data/lunarx_keys.json?t=${Date.now()}`;
            const req = https.get(bustUrl, {
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Pragma': 'no-cache'
              },
              timeout: 6000
            }, res => {
              if (res.statusCode === 200) {
                let body = '';
                res.on('data', chunk => body += chunk);
                res.on('end', () => resolve(body));
              } else {
                resolve(null);
              }
            });
            req.on('error', () => resolve(null));
            req.setTimeout(6000, () => {
              req.destroy();
              resolve(null);
            });
          });

          if (remoteRaw) {
            const parsed = JSON.parse(remoteRaw);
            if (parsed && parsed.axis && parsed.pitch) {
              const isSame = this.axis === parsed.axis && this.pitch === parsed.pitch;
              const currentTimestamp = this.globalKeys?.timestamp || 0;
              const remoteTimestamp = parsed.updatedAt || 0;

              if (isSame) {
                console.log('[LunarX] Remote keys match current keys');
              } else if (currentTimestamp > 0 && remoteTimestamp > 0 && remoteTimestamp <= currentTimestamp) {
                console.log('[LunarX] Remote keys are older than current live keys, keeping current verified keys');
              } else {
                console.log('[LunarX] Successfully synced cipher keys from remote repository');
                this._lastFailedKeyRefreshAt = 0;
                if (parsed.decoderConfig && parsed.decoderConfig.salt && parsed.decoderConfig.version) {
                  this.decoderConfig = { ...DEFAULT_DECODER_CONFIG, ...parsed.decoderConfig };
                }
                this.globalKeys = { axis: parsed.axis, pitch: parsed.pitch, timestamp: parsed.updatedAt || Date.now() };
                this.axis = parsed.axis;
                this.pitch = parsed.pitch;
                this.saveKeysToDisk(parsed.axis, parsed.pitch, this.decoderConfig);
                return [parsed.axis, parsed.pitch];
              }
            }
          }
        } catch (remoteErr) {
          console.warn('[LunarX] Remote key sync failed:', remoteErr.message);
        }

        this._lastFailedKeyRefreshAt = Date.now();
        return [this.axis, this.pitch];
      } finally {
        this._keyRefreshPromise = null;
      }
    })();

    return this._keyRefreshPromise;
  }

  // Verify stream manifest playability (follows up to 2 redirects)
  verifyM3u8(url, referer, origin) {
    if (!url) return Promise.resolve(false);
    // Unplayable CDN hosts (krussdomi / advancedairesearchlab has Cloudflare Super Bot Fight mode blocking all segments)
    if (url.includes('krussdomi') || url.includes('advancedairesearchlab')) {
      return Promise.resolve(false);
    }
    const checkOnce = (target, ref, orig, redirectsLeft = 2) => new Promise(resolve => {
      try {
        const client = target.startsWith('https://') ? https : http;
        const headers = {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          ...(ref ? { 'Referer': ref } : {}),
          ...(orig ? { 'Origin': orig } : {})
        };
        const req = client.get(target, { headers }, res => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
            const nextUrl = res.headers.location.startsWith('http')
              ? res.headers.location
              : new URL(res.headers.location, target).href;
            res.resume();
            return resolve(checkOnce(nextUrl, ref, orig, redirectsLeft - 1));
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            let chunk = '';
            res.on('data', c => {
              chunk += c;
              if (chunk.length > 50) {
                req.destroy();
                resolve({ ok: chunk.includes('#EXTM3U') || chunk.includes('EXTINF'), status: res.statusCode });
              }
            });
            res.on('end', () => {
              resolve({ ok: chunk.includes('#EXTM3U') || chunk.includes('EXTINF'), status: res.statusCode });
            });
          } else {
            res.resume();
            resolve({ ok: false, status: res.statusCode });
          }
        });
        req.on('error', () => resolve({ ok: false, status: 0 }));
        req.setTimeout(8000, () => {
          req.destroy();
          resolve({ ok: false, status: 0 });
        });
      } catch (e) {
        resolve({ ok: false, status: 0 });
      }
    });

    return checkOnce(url, referer, origin).then(res => {
      if (!res.ok && res.status === 403) {
        const altRef = (referer === 'https://lunarx.to/' || referer === 'https://lunarx.to') ? 'https://megaplay.buzz/' : 'https://lunarx.to/';
        const altOrig = (origin === 'https://lunarx.to' || origin === 'https://lunarx.to/') ? 'https://megaplay.buzz' : 'https://lunarx.to';
        return checkOnce(url, altRef, altOrig).then(r => r.ok);
      }
      return res.ok;
    });
  }

  // Resolve MyAnimeList (MAL) ID from AniList ID for AniSkip API lookup
  async getMalId(anilistId) {
    const id = parseInt(anilistId, 10);
    if (!id) return null;
    if (this.malIdCache && this.malIdCache.has(id)) {
      return this.malIdCache.get(id);
    }
    if (!this.malIdCache) this.malIdCache = new Map();

    try {
      const res = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({
          query: 'query ($id: Int) { Media(id: $id) { id idMal } }',
          variables: { id }
        }),
        signal: AbortSignal.timeout(5000)
      });
      if (res.ok) {
        const json = await res.json();
        const malId = json.data?.Media?.idMal;
        if (malId) {
          this.malIdCache.set(id, malId);
          return malId;
        }
      }
    } catch (e) {
      console.warn(`[AniSkip] Could not resolve MAL ID for AniList #${id}:`, e.message);
    }
    return null;
  }

  // Fetch frame-accurate community-verified OP & ED skip intervals from AniSkip API
  async fetchAniSkipTimes(malId, epNum, approxDuration = 0) {
    const mId = parseInt(malId, 10);
    const ep = parseInt(epNum, 10);
    if (!mId || !ep) return { intro: null, outro: null };

    const cacheKey = `${mId}:${ep}`;
    if (!this.aniSkipCache) this.aniSkipCache = new Map();
    if (this.aniSkipCache.has(cacheKey)) {
      return this.aniSkipCache.get(cacheKey);
    }

    try {
      const durParam = Math.round(approxDuration) || 0;
      const url = `https://api.aniskip.com/v2/skip-times/${mId}/${ep}?types[]=op&types[]=ed&episodeLength=${durParam}`;
      const res = await fetch(url, {
        headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(5000)
      });
      if (res.ok) {
        const json = await res.json();
        if (json.found && Array.isArray(json.results)) {
          let intro = null;
          let outro = null;
          for (const item of json.results) {
            if (item.skipType === 'op' && item.interval) {
              const s = Math.round(Number(item.interval.startTime) * 10) / 10;
              const e = Math.round(Number(item.interval.endTime) * 10) / 10;
              if (e > s && (e - s) >= 15) {
                intro = { start: Math.max(0, s), end: e };
              }
            } else if (item.skipType === 'ed' && item.interval) {
              const s = Math.round(Number(item.interval.startTime) * 10) / 10;
              const e = Math.round(Number(item.interval.endTime) * 10) / 10;
              if (e > s && (e - s) >= 15) {
                outro = { start: Math.max(0, s), end: e };
              }
            }
          }
          const result = { intro, outro };
          this.aniSkipCache.set(cacheKey, result);
          return result;
        }
      }
    } catch (e) {
      console.warn(`[AniSkip] Lookup failed for MAL #${mId} Ep #${ep}:`, e.message);
    }
    const emptyResult = { intro: null, outro: null };
    this.aniSkipCache.set(cacheKey, emptyResult);
    return emptyResult;
  }

  // Parse Opening and Ending timestamps from stream chapter metadata
  parseChaptersIntroOutro(chapters) {
    if (!Array.isArray(chapters) || chapters.length === 0) {
      return { intro: null, outro: null };
    }
    let intro = null;
    let outro = null;

    // 1. First pass for OP: Look for explicit Opening / OP / Theme Song
    for (const ch of chapters) {
      const title = String(ch.title || ch.name || '').trim().toLowerCase();
      const s = typeof ch.start_time === 'number' ? ch.start_time : (typeof ch.startTime === 'number' ? ch.startTime : (typeof ch.start === 'number' ? ch.start : null));
      const e = typeof ch.end_time === 'number' ? ch.end_time : (typeof ch.endTime === 'number' ? ch.endTime : (typeof ch.end === 'number' ? ch.end : null));
      if (s === null) continue;
      const dur = (e !== null && e > s) ? (e - s) : 90;

      if (!intro && /\b(op|opening(\s*theme|\s*song)?|theme\s*song|title\s*sequence)\b/i.test(title)) {
        intro = { start: Math.max(0, Math.round(s * 10) / 10), end: Math.round((e || (s + dur)) * 10) / 10 };
      }
    }

    // 2. Second pass for Intro if explicit OP was not found (matches "Intro" unless it's a tiny < 30s cold open)
    if (!intro) {
      for (const ch of chapters) {
        const title = String(ch.title || ch.name || '').trim().toLowerCase();
        const s = typeof ch.start_time === 'number' ? ch.start_time : (typeof ch.startTime === 'number' ? ch.startTime : (typeof ch.start === 'number' ? ch.start : null));
        const e = typeof ch.end_time === 'number' ? ch.end_time : (typeof ch.endTime === 'number' ? ch.endTime : (typeof ch.end === 'number' ? ch.end : null));
        if (s === null) continue;
        const dur = (e !== null && e > s) ? (e - s) : 90;

        if (/\bintro\b/i.test(title)) {
          intro = { start: Math.max(0, Math.round(s * 10) / 10), end: Math.round((e || (s + dur)) * 10) / 10 };
          break;
        }
      }
    }

    // 3. Look for Outro / Ending / Credits (occurring in second half of episode, > 180s)
    for (const ch of chapters) {
      const title = String(ch.title || ch.name || '').trim().toLowerCase();
      const s = typeof ch.start_time === 'number' ? ch.start_time : (typeof ch.startTime === 'number' ? ch.startTime : (typeof ch.start === 'number' ? ch.start : null));
      const e = typeof ch.end_time === 'number' ? ch.end_time : (typeof ch.endTime === 'number' ? ch.endTime : (typeof ch.end === 'number' ? ch.end : null));
      if (s === null) continue;
      const dur = (e !== null && e > s) ? (e - s) : 90;

      if (s > 180 && /\b(ed|ending(\s*theme|\s*song)?|outro|credits?|closing(\s*credits?|\s*theme)?|end\s*credits?)\b/i.test(title)) {
        outro = { start: Math.max(0, Math.round(s * 10) / 10), end: Math.round((e || (s + dur)) * 10) / 10 };
        break;
      }
    }

    return { intro, outro };
  }

  // Helper to resolve and decrypt 3rdprovider stream (Flixcloud / Zen)
  async resolve3rdProvider(id, ep, liveAxis, livePitch, fallbackSubtitles = [], type = 'sub', allowKeyRefresh = true) {
    const aParam = type === 'dub' ? '1' : '0';
    const apiPath = `/api/3rdprovider?anilist=${id}&episode=${ep}&m3u8=true&a=${aParam}&audio=${type}`;
    try {
      const res3rd = await this.get(apiPath);
      if (res3rd && res3rd.stream_data && res3rd.stream_data.m3u8_url) {
        // If dub was explicitly requested, ensure 3rdprovider actually has dub available
        if (type === 'dub' && res3rd.stream_data.has_dub === false) {
          console.log(`[LunarX] 3rdprovider reports has_dub: false for Anime #${id} Ep #${ep}`);
          return null;
        }

        let decrypted3rd = this.decryptM3u8(res3rd.stream_data.m3u8_url, liveAxis, livePitch);

        // If decryption failed with current keys, optionally refresh live keys once
        if (!decrypted3rd && allowKeyRefresh) {
          console.log('[LunarX] 3rdprovider decryption failed, refreshing live keys...');
          const [refreshedAxis, refreshedPitch] = await this.getDecryptionKeys(id, true);
          decrypted3rd = this.decryptM3u8(res3rd.stream_data.m3u8_url, refreshedAxis, refreshedPitch);
        }

        if (decrypted3rd && (decrypted3rd.startsWith('http://') || decrypted3rd.startsWith('https://'))) {
          // Determine upstream referer for 3rdprovider target
          let upRef = 'https://lunarx.to/';
          let upOrig = 'https://lunarx.to';
          if (
            decrypted3rd.includes('nexabloom') ||
            decrypted3rd.includes('veloxcdn') ||
            decrypted3rd.includes('voyage') ||
            decrypted3rd.includes('megaplay') ||
            decrypted3rd.includes('horizon') ||
            decrypted3rd.includes('broforgotsave') ||
            decrypted3rd.includes('playercdn') ||
            /\/anime\/[a-f0-9]{32}\//i.test(decrypted3rd)
          ) {
            upRef = 'https://megaplay.buzz/';
            upOrig = 'https://megaplay.buzz';
          } else if (decrypted3rd.includes('megavid')) {
            upRef = 'https://animex.one/';
            upOrig = 'https://animex.one';
          }

          // Verify stream is alive with upstream headers
          const isAlive = await this.verifyM3u8(decrypted3rd, upRef, upOrig);
          if (!isAlive) {
            console.warn('[LunarX] 3rdprovider stream manifest returned unplayable status');
            this.cache.delete(`GET:${apiPath}`);
            return null;
          }

          const rawSubs = Array.isArray(res3rd.stream_data?.subtitles)
            ? res3rd.stream_data.subtitles
            : (Array.isArray(res3rd.subtitles) ? res3rd.subtitles : []);

          const filteredSubs = rawSubs
            .filter(s => s && s.url && !String(s.language || s.lang || '').toLowerCase().includes('thumb'));
          const isDialogueTrack = (s) => {
            const label = String(s.title || s.language_name || s.label || '').toLowerCase();
            return !label.includes('episode name') && !label.includes('signs');
          };
          const hasFullEng = filteredSubs.some(s => String(s.language || s.lang || '').toLowerCase().startsWith('en') && isDialogueTrack(s));
          let pickedDefault = false;
          const subs = filteredSubs.map((s, idx) => {
            const label = s.title || s.language_name || s.label || s.language || s.lang || `Subtitle ${idx + 1}`;
            const lang = s.language || s.lang || 'en';
            const shouldDefault = hasFullEng
              ? (!pickedDefault && lang.toLowerCase().startsWith('en') && isDialogueTrack(s))
              : (!!s.is_default || idx === 0);
            if (shouldDefault) pickedDefault = true;
            return {
              id: `sub-3rd-${idx}`,
              label,
              lang,
              url: s.url ? `/api/lunarx/proxy/subtitle?url=${encodeURIComponent(s.url)}` : '',
              rawUrl: s.url,
              default: shouldDefault
            };
          });

          // Parse intro / outro from stream chapters
          const rawChapters = Array.isArray(res3rd.stream_data?.chapters) ? res3rd.stream_data.chapters : [];
          const chapterTimes = this.parseChaptersIntroOutro(rawChapters);
          let intro = chapterTimes.intro;
          let outro = chapterTimes.outro;

          // AniSkip lookup for frame-accurate, community-verified OP/ED skip times
          try {
            const malId = await this.getMalId(id);
            if (malId) {
              const aniSkipTimes = await this.fetchAniSkipTimes(malId, ep);
              if (aniSkipTimes.intro) intro = aniSkipTimes.intro;
              if (aniSkipTimes.outro) outro = aniSkipTimes.outro;
            }
          } catch (skipErr) {
            console.warn(`[LunarX] AniSkip lookup error for Anime #${id} Ep #${ep}:`, skipErr.message);
          }

          const token = encryptStreamToken({
            u: decrypted3rd,
            r: upRef,
            o: upOrig,
            d: type === 'dub' ? 1 : 0
          });
          const finalStreamUrl = `/api/stream/hls/live.m3u8?t=${token}`;

          return {
            success: true,
            anilistId: id,
            episodeNumber: ep,
            host: '3rdprovider',
            type: type,
            streamUrl: finalStreamUrl,
            quality: 'auto',
            isM3U8: true,
            intro: intro,
            outro: outro,
            chapters: rawChapters,
            subtitles: subs.length > 0 ? subs : fallbackSubtitles,
            availableHosts: ['zuna', 'yuki', 'nero', 'sora', 'loli', '3rdprovider']
          };
        }
        // Evict stale cached response if decryption failed even after refresh
        this.cache.delete(`GET:${apiPath}`);
      }
    } catch (e) {
      console.warn('[LunarX] 3rdprovider resolve error:', e.message);
    }
    return null;
  }

  // Fetch video streams, subtitles, and intro/outro timestamps with auto-fallback
  async getStream(anilistId, epNum, requestedHost = 'zuna', type = 'sub', visitedIds = new Set()) {
    const id = parseInt(anilistId, 10);
    const ep = parseInt(epNum, 10) || 1;
    if (!id) throw new Error('Invalid anilistId');

    // Circular recursion guard to prevent franchise/prequel loops
    if (visitedIds.has(id)) {
      throw new Error(`Recursion cycle prevented for Anime #${id}`);
    }
    visitedIds.add(id);

    // Obtain live cipher keys
    let [liveAxis, livePitch] = await this.getDecryptionKeys(id);

    // Determine host order based on audio type (sub vs dub)
    let hostsToTry = [];
    if (type === 'dub') {
      const preferredHost = (requestedHost && requestedHost !== 'zuna') ? requestedHost : '3rdprovider';
      hostsToTry = [preferredHost, '3rdprovider', 'nero', 'yuki', 'loli', 'sora'].filter(
        (h, idx, self) => self.indexOf(h) === idx && h !== 'zuna'
      );
    } else {
      hostsToTry = [requestedHost, '3rdprovider', 'nero', 'zuna', 'yuki', 'loli', 'sora'].filter(
        (h, idx, self) => self.indexOf(h) === idx
      );
    }

    let lastError = null;
    let fallbackSubtitles = [];

    const tryHostPass = async (passAxis, passPitch) => {
      let sawCipherFailure = false;
      for (const host of hostsToTry) {
        try {
          if (host === '3rdprovider') {
            const direct3rd = await this.resolve3rdProvider(id, ep, passAxis, passPitch, fallbackSubtitles, type, false);
            if (direct3rd) return { result: direct3rd, sawCipherFailure };
            continue;
          }

          const path = `/api/animes/vermillion/sources?id=${id}&host=${host}&epNum=${ep}&type=${type}`;
          const res = await this.get(path);

          if (res.success && res.data) {
            const rawSource = Array.isArray(res.data.sources) && res.data.sources[0];
            let candidateStreamUrl = null;

            if (Array.isArray(res.data.subtitles) && res.data.subtitles.length > 0 && fallbackSubtitles.length === 0) {
              fallbackSubtitles = res.data.subtitles.map((sub, i) => ({
                id: sub.id || `sub-${i}`,
                label: sub.label || sub.lang || `Subtitle ${i + 1}`,
                lang: sub.lang || 'en',
                url: sub.url ? `/api/lunarx/proxy/subtitle?url=${encodeURIComponent(sub.url)}` : '',
                rawUrl: sub.url,
                default: !!sub.default
              }));
            }

            // 1. Direct plain URL
            if (rawSource && rawSource.url && (rawSource.url.startsWith('http://') || rawSource.url.startsWith('https://'))) {
              candidateStreamUrl = rawSource.url;
            }

            // 2. Cipher decrypt using pass keys (defer expensive key refresh until Pass 1 finishes)
            if (!candidateStreamUrl && rawSource && rawSource.url) {
              const dec = this.decryptM3u8(rawSource.url, passAxis, passPitch);
              if (dec && (dec.startsWith('http://') || dec.startsWith('https://'))) {
                candidateStreamUrl = dec;
              } else {
                sawCipherFailure = true;
                this.cache.delete(`GET:${path}`);
              }
            }

            // 3. Dramahot subtitle master derivation (for sub only)
            if (!candidateStreamUrl && type !== 'dub' && Array.isArray(res.data.subtitles)) {
              const dramahotSub = res.data.subtitles.find(s => s.url && s.url.includes('dramahot.top'));
              if (dramahotSub) {
                candidateStreamUrl = dramahotSub.url.replace('/v/', '/p/').replace(/\/subs\/.*$/, '/master.m3u8');
              }
            }

            // Determine upstream referer and origin for stream verification and proxy routing
            let reqReferer = res.data?.headers?.Referer;
            let reqOrigin = res.data?.headers?.Origin;
            if (candidateStreamUrl) {
              if (
                candidateStreamUrl.includes('flixcloud') ||
                candidateStreamUrl.includes('vividcdn') ||
                candidateStreamUrl.includes('fallencdn') ||
                candidateStreamUrl.includes('matrixcdn') ||
                candidateStreamUrl.includes('furrycdn') ||
                candidateStreamUrl.includes('monsooncdn') ||
                candidateStreamUrl.includes('quarrycdn') ||
                candidateStreamUrl.includes('/_v8/') ||
                candidateStreamUrl.includes('/_v7/')
              ) {
                reqReferer = 'https://lunarx.to/';
                reqOrigin = 'https://lunarx.to';
              } else if (host === 'nero' || candidateStreamUrl.includes('megavid')) {
                reqReferer = reqReferer || 'https://animex.one/';
                reqOrigin = reqOrigin || 'https://animex.one';
              } else if (candidateStreamUrl.includes('dramahot') || candidateStreamUrl.includes('drama1.cfd') || candidateStreamUrl.includes('zokoanime')) {
                reqReferer = 'https://zokoanime.video/';
                reqOrigin = 'https://zokoanime.video';
              } else if (
                host === 'yuki' ||
                host === 'zuna' ||
                candidateStreamUrl.includes('nexabloom') ||
                candidateStreamUrl.includes('veloxcdn') ||
                candidateStreamUrl.includes('voyage') ||
                candidateStreamUrl.includes('megaplay') ||
                candidateStreamUrl.includes('horizon') ||
                candidateStreamUrl.includes('broforgotsave') ||
                candidateStreamUrl.includes('playercdn') ||
                /\/anime\/[a-f0-9]{32}\//i.test(candidateStreamUrl) ||
                /seg-\d+/i.test(candidateStreamUrl) ||
                /-v\d+-a\d+/i.test(candidateStreamUrl) ||
                /index-f\d+/i.test(candidateStreamUrl)
              ) {
                reqReferer = 'https://megaplay.buzz/';
                reqOrigin = 'https://megaplay.buzz';
              } else if (candidateStreamUrl.includes('krussdomi') || candidateStreamUrl.includes('kaa.lt')) {
                reqReferer = 'https://kaa.lt/';
                reqOrigin = 'https://kaa.lt';
              } else if (candidateStreamUrl.includes('echovideo')) {
                reqReferer = (reqReferer && reqReferer.includes('echovideo')) ? reqReferer : 'https://play.echovideo.ru/';
                reqOrigin = 'https://play.echovideo.ru';
              } else if (!reqReferer) {
                reqReferer = 'https://lunarx.to/';
                reqOrigin = 'https://lunarx.to';
              }
            }

            // Verify playability of candidate stream before accepting
            if (candidateStreamUrl) {
              const isAlive = await this.verifyM3u8(candidateStreamUrl, reqReferer, reqOrigin);
              if (!isAlive) {
                console.warn(`[LunarX] Host "${host}" stream is unplayable/forbidden, trying next host...`);
                this.cache.delete(`GET:${path}`);
                candidateStreamUrl = null;
              }
            }

            if (candidateStreamUrl) {
              const subtitles = (res.data.subtitles || []).map((sub, i) => ({
                id: sub.id || `sub-${i}`,
                label: sub.label || sub.lang || `Subtitle ${i + 1}`,
                lang: sub.lang || 'en',
                url: sub.url ? `/api/stream/hls/sub.vtt?t=${encryptStreamToken({ u: sub.url, r: reqReferer, o: reqOrigin })}` : '',
                default: !!sub.default
              }));

              const token = encryptStreamToken({
                u: candidateStreamUrl,
                r: reqReferer,
                o: reqOrigin,
                d: type === 'dub' ? 1 : 0
              });
              const finalStreamUrl = `/api/stream/hls/live.m3u8?t=${token}`;

              let streamIntro = res.data.intro || null;
              let streamOutro = res.data.outro || null;

              // Enhance with AniSkip for frame-accurate OP/ED times
              try {
                const malId = await this.getMalId(id);
                if (malId) {
                  const aniSkipTimes = await this.fetchAniSkipTimes(malId, ep);
                  if (aniSkipTimes.intro) streamIntro = aniSkipTimes.intro;
                  if (aniSkipTimes.outro) streamOutro = aniSkipTimes.outro;
                }
              } catch (skipErr) { }

              return {
                result: {
                  success: true,
                  anilistId: id,
                  episodeNumber: ep,
                  host: host,
                  type: type,
                  streamUrl: finalStreamUrl,
                  quality: rawSource?.quality || 'auto',
                  isM3U8: true,
                  intro: streamIntro,
                  outro: streamOutro,
                  chapters: Array.isArray(res.data.chapters) ? res.data.chapters : [],
                  subtitles: subtitles.length > 0 ? subtitles : fallbackSubtitles,
                  availableHosts: ['zuna', 'yuki', 'nero', 'sora', 'loli', '3rdprovider']
                },
                sawCipherFailure
              };
            }
          }
        } catch (err) {
          lastError = err;
        }
      }
      return { result: null, sawCipherFailure };
    };

    // Pass 1: fast resolution using current keys without blocking on HTML scrapes
    const pass1 = await tryHostPass(liveAxis, livePitch);
    if (pass1.result) return pass1.result;

    // Pass 2: if decryption failed across providers, force-refresh live keys once and retry
    if (pass1.sawCipherFailure) {
      console.log(`[LunarX] Stream cipher mismatch for Anime #${id} Ep #${ep}, refreshing live keys...`);
      const [refreshedAxis, refreshedPitch] = await this.getDecryptionKeys(id, true);
      if (refreshedAxis !== liveAxis || refreshedPitch !== livePitch) {
        const pass2 = await tryHostPass(refreshedAxis, refreshedPitch);
        if (pass2.result) return pass2.result;
      }
    }

    // Safety net: Try 3rdprovider directly if not tried yet
    if (!hostsToTry.includes('3rdprovider')) {
      const direct3rd = await this.resolve3rdProvider(id, ep, this.axis || liveAxis, this.pitch || livePitch, fallbackSubtitles, type, false);
      if (direct3rd) return direct3rd;
    }

    // If dub was requested but no playable dub stream exists, gracefully fall back to clear Japanese sub stream
    if (type === 'dub' && !visitedIds.has(`${id}:sub_fallback`)) {
      console.log(`[LunarX] Dub unavailable for Anime #${id} Ep #${ep}, falling back to clear sub stream...`);
      const safeVisited = new Set(visitedIds);
      safeVisited.add(`${id}:sub_fallback`);
      safeVisited.delete(id); // Allow resolving the sub stream for the same anime without triggering self-recursion guard
      const fallbackResult = await this.getStream(id, ep, 'zuna', 'sub', safeVisited);
      if (fallbackResult && fallbackResult.streamUrl) {
        return {
          ...fallbackResult,
          isFallbackSub: true
        };
      }
    }

    // Safety net 2: At most 1 hop of franchise/prequel fallback so unavailable entries don't cascade
    // Skip franchise fallback when key refresh is in cooldown (returning direct embed fallback quickly)
    const numericVisitedCount = [...visitedIds].filter(v => typeof v === 'number').length;
    const keyRefreshCoolingDown = !!(this._lastFailedKeyRefreshAt && (Date.now() - this._lastFailedKeyRefreshAt < this._keyRefreshCooldownMs));
    if (numericVisitedCount <= 1 && !keyRefreshCoolingDown) try {
      console.log(`[LunarX] No direct sources for Anime #${id}, checking franchise relations/prequels...`);
      const media = await this.getAniListMedia(id);
      if (media && Array.isArray(media.seasons) && media.seasons.length > 0) {
        const candidateSeason = media.seasons.find(s => !visitedIds.has(s.anilistId) && s.anilistId !== id && (s.episodes > 0 || s.episodeCount > 0));
        if (candidateSeason) {
          console.log(`[LunarX] Falling back to franchise season #${candidateSeason.anilistId} (${candidateSeason.title}) for Anime #${id}...`);
          const franchiseResult = await this.getStream(candidateSeason.anilistId, 1, requestedHost, type, visitedIds);
          if (franchiseResult && franchiseResult.streamUrl) {
            return {
              ...franchiseResult,
              isFranchiseFallback: true,
              originalAnilistId: id,
              fallbackTitle: candidateSeason.title,
            };
          }
        }
      }

      if (media && media.title) {
        const cleanTitle = media.title.split(':')[0].replace(/Season \d+|Part \d+/i, '').trim();
        if (cleanTitle.length >= 3) {
          const searchResults = await this.search(cleanTitle, 5);
          const match = (searchResults || []).find(r => !visitedIds.has(r.anilistId) && r.anilistId !== id && (r.episodes > 0 || r.episodeCount > 0));
          if (match) {
            console.log(`[LunarX] Falling back to searched franchise title #${match.anilistId} (${match.title}) for Anime #${id}...`);
            const searchFallbackResult = await this.getStream(match.anilistId, 1, requestedHost, type, visitedIds);
            if (searchFallbackResult && searchFallbackResult.streamUrl) {
              return {
                ...searchFallbackResult,
                isFranchiseFallback: true,
                originalAnilistId: id,
                fallbackTitle: match.title,
              };
            }
          }
        }
      }
    } catch (fallbackErr) {
      console.warn(`[LunarX] Franchise fallback error for #${id}:`, fallbackErr.message);
    }

    // Final fallback: return the LunarX web watch page for direct iframe playback (no decryption/proxy needed)
    if (id > 0 && ep > 0 && numericVisitedCount <= 1) {
      return {
        success: true,
        anilistId: id,
        episodeNumber: ep,
        host: 'lunarx-embed',
        type: type,
        streamUrl: null,
        embedUrl: `https://lunarx.cz/anime/${id}/1/${ep}`,
        isEmbed: true,
        isM3U8: false,
        subtitles: fallbackSubtitles,
        availableHosts: ['zuna', 'yuki', 'nero', 'sora', 'loli', '3rdprovider']
      };
    }

    throw new Error(`Failed to retrieve playable stream for Anime #${id} Episode #${ep}: ${lastError ? lastError.message : 'No active sources'}`);
  }
}

module.exports = new LunarXService();

