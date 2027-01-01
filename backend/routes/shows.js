const express = require('express');
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const jwt = require('jsonwebtoken');
const { getAllUploadRoots } = require('../s3');
const discordNotifier = require('../services/discordNotifier');

const router = express.Router();
const prisma = new PrismaClient();

async function getOptionalViewer(req) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET || 'infinx_anime_jwt_secret_key_9981');
    const uid = decoded.userId || decoded.id;
    if (!uid) return null;
    const u = await prisma.user.findUnique({
      where: { id: parseInt(uid, 10) },
      select: { id: true, username: true, vipRank: true, level: true, email: true, isBanned: true },
    });
    if (!u || u.isBanned) return null;
    return {
      id: u.id,
      username: u.username || (u.email ? u.email.split('@')[0] : `User #${u.id}`),
      vipRank: u.vipRank,
      level: u.level,
    };
  } catch (_) {
    return null;
  }
}

// Get all shows
router.get('/', async (req, res) => {
  try {
    const shows = await prisma.show.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        categories: {
          include: { category: true }
        },
        episodes: {
          orderBy: { episodeNumber: 'asc' }
        }
      }
    });
    res.json(shows);
  } catch (error) {
    console.error('Error fetching shows list:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Get featured shows for carousel (guarantees Slide #1 is reserved for Spotlight)
const CAROUSEL_BANNERS_FILE = path.join(__dirname, '../data/carousel_banners.json');

router.get('/carousel', async (req, res) => {
  try {
    let banners = [];
    if (fs.existsSync(CAROUSEL_BANNERS_FILE)) {
      try {
        const raw = fs.readFileSync(CAROUSEL_BANNERS_FILE, 'utf8');
        if (raw && raw.trim()) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length > 0) {
            banners = parsed;
          }
        }
      } catch (e) {
        console.error('Error reading carousel_banners.json:', e);
      }
    }

    if (banners.length > 0) {
      // Find explicit spotlight banner or designate Slide #1
      const spotlightIdx = banners.findIndex(b => b.isSpotlight);
      if (spotlightIdx > 0) {
        const [spotlightItem] = banners.splice(spotlightIdx, 1);
        banners.unshift(spotlightItem);
      } else if (spotlightIdx === -1) {
        banners[0].isSpotlight = true;
      }
      banners.forEach((b, idx) => {
        b.isSpotlight = (idx === 0);
      });

      // Hydrate local show records with Prisma episodes and categories
      const hydrated = await Promise.all(banners.map(async (banner, idx) => {
        if (banner.type === 'show' && banner.showId) {
          try {
            const showRecord = await prisma.show.findUnique({
              where: { id: parseInt(banner.showId, 10) },
              include: {
                categories: { include: { category: true } },
                episodes: { orderBy: { episodeNumber: 'asc' } }
              }
            });
            if (showRecord) {
              return {
                ...showRecord,
                ...banner,
                id: showRecord.id,
                showId: showRecord.id,
                title: banner.title || showRecord.title,
                description: banner.description || showRecord.description,
                banner: banner.banner || showRecord.banner,
                poster: banner.poster || showRecord.poster,
                rating: banner.rating || showRecord.rating,
                year: banner.year || showRecord.year,
                episodes: showRecord.episodes,
                categories: showRecord.categories,
                isSpotlight: idx === 0,
                isLunar: false
              };
            }
          } catch (e) { }
        }

        const aid = banner.anilistId || (typeof banner.id === 'string' && banner.id.startsWith('anime-') ? parseInt(banner.id.replace('anime-', ''), 10) : null);
        return {
          ...banner,
          anilistId: aid,
          isLunar: banner.type === 'anime' || !!aid,
          isSpotlight: idx === 0
        };
      }));

      return res.json(hydrated);
    }

    // Fallback if no carousel_banners configured yet
    const featuredShows = await prisma.show.findMany({
      where: { isFeatured: true },
      take: 5,
      orderBy: { rating: 'desc' },
      include: {
        categories: {
          include: {
            category: true,
          },
        },
        episodes: {
          orderBy: { episodeNumber: 'asc' },
        },
      },
    });

    if (featuredShows.length > 0) {
      featuredShows.forEach((s, idx) => { s.isSpotlight = (idx === 0); });
      return res.json(featuredShows);
    }

    // Secondary fallback to top rated shows
    const topShows = await prisma.show.findMany({
      take: 5,
      orderBy: { rating: 'desc' },
      include: {
        categories: {
          include: {
            category: true,
          },
        },
        episodes: {
          orderBy: { episodeNumber: 'asc' },
        },
      },
    });
    topShows.forEach((s, idx) => { s.isSpotlight = (idx === 0); });
    res.json(topShows);
  } catch (error) {
    console.error('Error fetching carousel shows:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Get shows grouped by categories (for home grid sections)
router.get('/categories', async (req, res) => {
  try {
    const categoriesWithShows = await prisma.category.findMany({
      include: {
        shows: {
          include: {
            show: {
              include: {
                categories: {
                  include: {
                    category: true
                  }
                },
                episodes: {
                  orderBy: { episodeNumber: 'asc' },
                }
              }
            },
          },
        },
      },
    });

    // Clean up response structure: map categories to include flat list of shows
    const result = categoriesWithShows.map(cat => ({
      id: cat.id,
      name: cat.name,
      slug: cat.slug,
      shows: cat.shows.map(cs => cs.show),
    }));

    res.json(result);
  } catch (error) {
    console.error('Error fetching categories:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Search shows (local database + LunarX anime shows)
router.get('/search', async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || !q.trim()) {
      return res.json([]);
    }

    const searchTerm = q.trim();
    const shows = await prisma.show.findMany({
      where: {
        OR: [
          { title: { contains: searchTerm } },
          { description: { contains: searchTerm } },
        ],
      },
      include: {
        categories: {
          include: {
            category: true,
          },
        },
        episodes: {
          orderBy: { episodeNumber: 'asc' },
        },
      },
    });

    // Also search LunarX anime catalog to offer complete anime coverage
    try {
      const lunarx = require('../services/lunarx');
      const lunarResults = await lunarx.search(searchTerm, 15);
      const formattedLunar = (lunarResults || []).map(l => ({
        id: `lunar-${l.anilistId}`,
        anilistId: l.anilistId,
        title: l.title,
        description: l.description || '',
        rating: l.rating || '8.8',
        year: l.year || 2024,
        poster: l.poster,
        banner: l.banner,
        isLunar: true,
        categories: (l.genres || []).map(g => ({ category: { name: g } })),
        episodes: []
      }));

      // Deduplicate by title if locally existing
      const localTitles = new Set(shows.map(s => s.title.toLowerCase().trim()));
      const filteredLunar = formattedLunar.filter(l => !localTitles.has(l.title.toLowerCase().trim()));

      return res.json([...shows, ...filteredLunar]);
    } catch (lunarErr) {
      console.warn('Anime search fallback:', lunarErr.message);
      return res.json(shows);
    }
  } catch (error) {
    console.error('Search error:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

function formatEpisodeWithServers(ep) {
  if (!ep) return ep;
  const isS3 = (url) => url && (url.includes('amazonaws.com') || (url.startsWith('http') && !url.includes('/uploads/')));
  const isLocal = (url) => url && (url.startsWith('/uploads') || url.includes('/uploads/'));

  const s3Url = ep.s3Url || (isS3(ep.videoUrl) ? ep.videoUrl : null);
  const localUrl = ep.localUrl || (isLocal(ep.videoUrl) ? ep.videoUrl : null);

  const servers = [];
  if (s3Url) {
    servers.push({
      id: 's3',
      name: 'Server 1',
      shortName: 'Server 1',
      badge: 'AWS S3',
      url: s3Url,
      type: 'cloud'
    });
  }
  if (localUrl) {
    servers.push({
      id: 'local',
      name: 'Server 2',
      shortName: 'Server 2',
      badge: 'Local Disk',
      url: localUrl,
      type: 'local'
    });
  }

  return {
    ...ep,
    s3Url,
    localUrl,
    servers,
    defaultServer: servers.length > 0 ? servers[0].id : null,
    videoUrl: ep.videoUrl || (servers.length > 0 ? servers[0].url : null)
  };
}

const ANIME_VIEWS_FILE = path.join(__dirname, '..', 'data', 'anime_views.json');

function getAnimeViewsStore() {
  try {
    const dataDir = path.join(__dirname, '..', 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(ANIME_VIEWS_FILE)) {
      return JSON.parse(fs.readFileSync(ANIME_VIEWS_FILE, 'utf-8'));
    }
  } catch (err) {
    console.error('Error reading anime_views.json:', err);
  }
  return { episodes: {}, shows: {} };
}

function saveAnimeViewsStore(data) {
  try {
    const dataDir = path.join(__dirname, '..', 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(ANIME_VIEWS_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err) {
    console.error('Error saving anime_views.json:', err);
  }
}

function getAnimeInitialSeedViews(lunarId, epNum) {
  let hash = 0;
  const str = String(lunarId || '1735');
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  const base = (Math.abs(hash) % 4800) + 1200;
  return base + (parseInt(epNum || 1) * 23);
}

// POST /api/shows/episode/view - Increment episode and show views dynamically
router.post('/episode/view', async (req, res) => {
  try {
    const { episodeId, lunarId, episodeNumber } = req.body;
    const rawEpId = String(episodeId || '').trim();
    const isDbEpisode = /^\d+$/.test(rawEpId);

    if (isDbEpisode) {
      try {
        const ep = await prisma.episode.update({
          where: { id: parseInt(rawEpId) },
          data: { views: { increment: 1 } },
          include: { show: true }
        });
        if (ep.showId) {
          await prisma.show.update({
            where: { id: ep.showId },
            data: { views: { increment: 1 } }
          }).catch(() => {});
        }
        getOptionalViewer(req).then(viewer => {
          if (!viewer) return;
          discordNotifier.notifySiteActivity({
            type: 'watching',
            sessionKey: `user:${viewer.id}`,
            user: viewer,
            page: `/watch?id=${ep.showId}&ep=${ep.episodeNumber}`,
            showTitle: ep.show?.title || `Show #${ep.showId}`,
            episodeNumber: ep.episodeNumber,
            episodeTitle: ep.title,
            episodeId: String(ep.id),
            mediaType: 'Local',
            userAgent: req.headers['user-agent'],
          });
        }).catch(() => {});
        return res.json({ success: true, views: ep.views });
      } catch (e) {
        // Fall back to anime store
      }
    }

    const anilistIdVal = String(lunarId || (rawEpId.startsWith('lunar-') ? rawEpId.split('-')[1] : 'anime'));
    const epNumVal = parseInt(episodeNumber || (rawEpId.startsWith('lunar-') ? rawEpId.split('-')[2] : 1)) || 1;
    const epKey = rawEpId.startsWith('lunar-') ? rawEpId : `lunar-${anilistIdVal}-${epNumVal}`;

    const store = getAnimeViewsStore();
    if (!store.episodes) store.episodes = {};
    if (!store.shows) store.shows = {};

    if (store.episodes[epKey] === undefined) {
      store.episodes[epKey] = getAnimeInitialSeedViews(anilistIdVal, epNumVal);
    }
    store.episodes[epKey] += 1;

    if (store.shows[anilistIdVal] === undefined) {
      store.shows[anilistIdVal] = store.episodes[epKey] * 3;
    } else {
      store.shows[anilistIdVal] += 1;
    }

    saveAnimeViewsStore(store);

    getOptionalViewer(req).then(viewer => {
      if (!viewer) return;
      discordNotifier.notifySiteActivity({
        type: 'watching',
        sessionKey: `user:${viewer.id}`,
        user: viewer,
        page: `/watch?id=${anilistIdVal}&ep=${epNumVal}`,
        showTitle: req.body.showTitle || `Anime #${anilistIdVal}`,
        episodeNumber: epNumVal,
        episodeId: epKey,
        mediaType: 'Anime',
        userAgent: req.headers['user-agent'],
      });
    }).catch(() => {});

    res.json({
      success: true,
      episodeId: epKey,
      views: store.episodes[epKey],
      showViews: store.shows[anilistIdVal]
    });
  } catch (error) {
    console.error('Error tracking episode view:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /api/shows/episode/view - Fetch views count
router.get('/episode/view', async (req, res) => {
  try {
    const rawEpId = String(req.query.episodeId || '').trim();
    const lunarId = String(req.query.lunarId || '');
    const epNum = parseInt(req.query.episodeNumber || 1) || 1;

    const isDbEpisode = /^\d+$/.test(rawEpId);
    if (isDbEpisode) {
      try {
        const ep = await prisma.episode.findUnique({ where: { id: parseInt(rawEpId) } });
        if (ep) return res.json({ success: true, views: ep.views });
      } catch (_) {}
    }

    const anilistIdVal = String(lunarId || (rawEpId.startsWith('lunar-') ? rawEpId.split('-')[1] : 'anime'));
    const epKey = rawEpId.startsWith('lunar-') ? rawEpId : `lunar-${anilistIdVal}-${epNum}`;

    const store = getAnimeViewsStore();
    const currentViews = store.episodes && store.episodes[epKey] !== undefined
      ? store.episodes[epKey]
      : getAnimeInitialSeedViews(anilistIdVal, epNum);

    res.json({ success: true, episodeId: epKey, views: currentViews });
  } catch (error) {
    console.error('Error getting views:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});


// Get single show by ID
router.get('/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ error: 'Invalid show ID.' });
    }

    const show = await prisma.show.findUnique({
      where: { id },
      include: {
        categories: {
          include: {
            category: true,
          },
        },
        episodes: {
          orderBy: { episodeNumber: 'asc' },
        },
      },
    });

    if (!show) {
      return res.status(404).json({ error: 'Show not found.' });
    }

    const enrichedEpisodes = (show.episodes || []).map(formatEpisodeWithServers);
    res.json({
      ...show,
      episodes: enrichedEpisodes
    });
  } catch (error) {
    console.error('Error fetching show:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Get single episode by ID (for the video player)
router.get('/episodes/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ error: 'Invalid episode ID.' });
    }

    let episode = null;
    try {
      episode = await prisma.episode.findUnique({
        where: { id },
        include: {
          show: {
            include: {
              categories: {
                include: {
                  category: true,
                },
              },
              episodes: {
                orderBy: { episodeNumber: 'asc' },
              },
            },
          },
        },
      });
    } catch (queryErr) {
      console.warn('Detailed episode query failed, trying basic query:', queryErr.message);
      episode = await prisma.episode.findUnique({
        where: { id },
      });
      if (episode && episode.showId) {
        try {
          episode.show = await prisma.show.findUnique({
            where: { id: episode.showId },
            include: {
              categories: { include: { category: true } },
              episodes: { orderBy: { episodeNumber: 'asc' } },
            },
          });
        } catch (e) {
          console.warn('Failed to load show for episode:', e.message);
        }
      }
    }

    if (!episode) {
      return res.status(404).json({ error: 'Episode not found.' });
    }

    // Auto-heal: If videoUrl is not set or status is not COMPLETED, check if master.m3u8 is already on disk
    if (!episode.videoUrl || episode.transcodeStatus !== 'COMPLETED') {
      try {
        const uploadRoots = getAllUploadRoots();
        const cleanKey = `videos/show_${episode.showId}/ep_${episode.id}`;
        const hasMaster = uploadRoots.some(root => fs.existsSync(path.join(root, cleanKey, 'master.m3u8')));
        if (hasMaster) {
          const resolvedUrl = `/uploads/${cleanKey}/master.m3u8`;
          episode.videoUrl = resolvedUrl;
          episode.transcodeStatus = 'COMPLETED';
          const completedStageDetails = JSON.stringify({
            uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
            transcoding: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
            uploadS3: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' }
          });
          episode.stageDetails = completedStageDetails;

          // Asynchronously heal database without blocking response
          prisma.episode.update({
            where: { id: episode.id },
            data: {
              transcodeStatus: 'COMPLETED',
              videoUrl: resolvedUrl,
              stageDetails: completedStageDetails
            }
          }).catch(err => console.warn(`[Shows Auto-Heal DB] Ep #${episode.id}:`, err.message));
        }
      } catch (checkErr) {
        // Continue if disk check fails
      }
    }

    // Increment episode views safely
    try {
      await prisma.episode.update({
        where: { id },
        data: { views: { increment: 1 } },
      });
    } catch (viewErr) {
      // Ignore view increment error
    }

    if (episode.show && Array.isArray(episode.show.episodes)) {
      episode.show.episodes = episode.show.episodes.map(formatEpisodeWithServers);
    }

    const formatted = formatEpisodeWithServers(episode);
    res.json(formatted);
  } catch (error) {
    console.error('Error fetching episode:', error);
    res.status(500).json({ error: 'Internal server error: ' + (error.message || '') });
  }
});

module.exports = router;
