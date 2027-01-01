const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

// Load environment variables from current directory, parent root directory, or working directory
const possibleEnvPaths = [
  path.join(__dirname, '.env'),
  path.join(__dirname, '..', '.env'),
  path.join(process.cwd(), '.env')
];
for (const envPath of possibleEnvPaths) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
  }
}
dotenv.config();

if (!process.env.DATABASE_URL) {
  const dbHost = process.env.MYSQL_HOST || 'localhost';
  const dbPort = process.env.MYSQL_PORT || '3306';
  const dbUser = process.env.MYSQL_USER || 'root';
  const dbPass = process.env.MYSQL_PASSWORD || '9981';
  const dbName = process.env.MYSQL_DB || 'infinx';
  process.env.DATABASE_URL = `mysql://${dbUser}:${dbPass}@${dbHost}:${dbPort}/${dbName}`;
}

const {
  getUploadsDir,
  getDefaultUploadsDir,
  getAllUploadRoots,
  normalizePlatformPath,
  checkDiskSpace,
  pruneUploadRoots,
} = require('./s3');

// Load persistent storage settings from settings.json BEFORE loading routes & queue manager
try {
  const defaultUploads = getDefaultUploadsDir();
  const tempSettingsFile = path.join(defaultUploads, 'settings.json');
  if (fs.existsSync(tempSettingsFile)) {
    const s = JSON.parse(fs.readFileSync(tempSettingsFile, 'utf8'));
    if (s.storageType) {
      process.env.STORAGE_TYPE = String(s.storageType).toLowerCase().trim();
    }
    if (s.localStoragePath !== undefined && String(s.localStoragePath).trim() !== '') {
      process.env.LOCAL_STORAGE_PATH = normalizePlatformPath(s.localStoragePath);
    }
  }
} catch (e) { }

const authRouter = require('./routes/auth');
const showsRouter = require('./routes/shows');
const userRouter = require('./routes/user');
const adminRouter = require('./routes/admin');
const webhooksRouter = require('./routes/webhooks');
const commentsRouter = require('./routes/comments');
const lunarxRouter = require('./routes/lunarx');
const transcodeQueueManager = require('./services/TranscodeQueueManager');
const discordNotifier = require('./services/discordNotifier');
const { PrismaClient } = require('@prisma/client');
const jwt = require('jsonwebtoken');
const activityPrisma = new PrismaClient();
const { authenticate, requireAdmin } = require('./middleware/auth');

// Auto-sync any unfinished transcode tasks from DB into sequential queue
transcodeQueueManager.syncPendingFromDB();
transcodeQueueManager.startRedisWatcher();

const app = express();
const PORT = process.env.PORT || 8000;

// Trust reverse proxy headers (X-Forwarded-Proto, X-Forwarded-Host from Vercel / Cloudflare)
app.enable('trust proxy');

// Enable CORS for frontend flexibility
app.use(cors());

// HTTP Security Headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Parse requests
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Log requests
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// API Routes
app.use('/api/auth', authRouter);
app.use('/api/shows', showsRouter);
app.use('/api/stream', lunarxRouter);
app.use('/api/anime', lunarxRouter);
app.use('/api/lunarx', lunarxRouter);
app.use('/api/user', userRouter);
app.use('/api/admin', adminRouter);
app.use('/api/webhooks', webhooksRouter);
app.use('/api/comments', commentsRouter);

// Lightweight live site activity endpoint (feeds private Discord #activity channel via edit-in-place)
app.post('/api/activity/ping', express.text({ type: 'text/plain', limit: '4kb' }), async (req, res) => {
  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (_) { body = {}; }
    }
    body = body && typeof body === 'object' ? body : {};

    let user = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET || 'infinx_anime_jwt_secret_key_9981');
        const uid = decoded.userId || decoded.id;
        if (uid) {
          const dbUser = await activityPrisma.user.findUnique({
            where: { id: parseInt(uid, 10) },
            select: { id: true, username: true, vipRank: true, level: true, email: true, isBanned: true },
          });
          if (dbUser && !dbUser.isBanned) {
            user = {
              id: dbUser.id,
              username: dbUser.username || (dbUser.email ? dbUser.email.split('@')[0] : `User #${dbUser.id}`),
              vipRank: dbUser.vipRank,
              level: dbUser.level,
            };
          }
        }
      } catch (_) { }
    }

    const rawSessionId = String(body.sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    const sessionKey = user ? `user:${user.id}` : `guest:${rawSessionId || 'anon'}`;
    const allowedTypes = ['visit', 'watching', 'heartbeat', 'search', 'leave'];
    const type = allowedTypes.includes(body.event) ? body.event : 'visit';

    discordNotifier.notifySiteActivity({
      type,
      sessionKey,
      user,
      page: body.page ? String(body.page).slice(0, 180) : null,
      searchQuery: body.searchQuery ? String(body.searchQuery).slice(0, 120) : null,
      referrer: body.referrer ? String(body.referrer).slice(0, 200) : req.headers.referer,
      userAgent: req.headers['user-agent'],
      showTitle: body.showTitle ? String(body.showTitle).slice(0, 120) : null,
      episodeNumber: body.episodeNumber ? parseInt(body.episodeNumber, 10) || null : null,
      episodeTitle: body.episodeTitle ? String(body.episodeTitle).slice(0, 120) : null,
      episodeId: body.episodeId ? String(body.episodeId).slice(0, 60) : null,
      progress: typeof body.progress === 'number' ? body.progress : null,
      duration: typeof body.duration === 'number' ? body.duration : null,
      mediaType: body.mediaType ? String(body.mediaType).slice(0, 30) : null,
    });

    res.status(204).end();
  } catch (_) {
    res.status(204).end();
  }
});

const realtimeService = require('./services/RealtimeService');

// Public Community Live Chat API
app.get('/api/public-chat/messages', (req, res) => {
  res.json(realtimeService.getPublicMessages());
});

app.post('/api/public-chat/messages', (req, res) => {
  const { user, text, role, avatar, avatarFrame, sticker, gif, mention, level, rank } = req.body;
  const msg = realtimeService.addPublicMessage(user, text, role, { avatar, avatarFrame, sticker, gif, mention, level, rank });
  if (!msg) {
    return res.status(400).json({ error: 'Message cannot be empty.' });
  }
  res.json(msg);
});

app.get('/api/public-chat/poll', (req, res) => {
  res.json(realtimeService.getPublicPoll());
});

app.post('/api/public-chat/poll/vote', (req, res) => {
  const { optionId } = req.body;
  const poll = realtimeService.votePoll(optionId);
  res.json(poll);
});

// Admin Delete Public Chat Message Endpoint
app.delete('/api/public-chat/messages/:id', authenticate, requireAdmin, (req, res) => {
  const messageId = req.params.id;
  const deleted = realtimeService.deletePublicMessage(messageId);
  if (!deleted) {
    return res.status(404).json({ error: 'Message not found or already deleted.' });
  }
  res.json({ success: true, messageId });
});



// Mobile APK Direct Download Endpoint
app.get('/api/download/app', (req, res) => {
  const possibleApkPaths = [
    path.join(__dirname, '../uploads/infinx-app.apk'),
    path.join(__dirname, '../mobile/android/app/build/outputs/apk/release/app-release.apk'),
    path.join(__dirname, '../mobile/android/app/build/outputs/apk/debug/app-debug.apk')
  ];
  const apkFile = possibleApkPaths.find(p => fs.existsSync(p));
  if (apkFile) {
    return res.download(apkFile, 'infinx-anime.apk');
  }
  res.redirect('https://images.unsplash.com/photo-1578662996442-48f60103fc96?w=500');
});

// Resolve settings file path inside persistent default uploads directory
const settingsPath = path.join(getDefaultUploadsDir(), 'settings.json');

// Settings Endpoint (Public only receives safe display properties; Admins receive full config)
app.get('/api/settings', (req, res) => {
  try {
    let settings = { bannerSlideTime: 6000 };
    if (fs.existsSync(settingsPath)) {
      try {
        settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      } catch (e) { }
    }

    const payload = {
      bannerSlideTime: settings.bannerSlideTime || 6000,
    };

    // Only expose internal storage paths and S3 bucket details if requested by an Admin
    let isAdmin = false;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET || 'infinx_anime_jwt_secret_key_9981');
        if (decoded && decoded.role === 'ADMIN') {
          isAdmin = true;
        }
      } catch (e) { }
    }

    if (isAdmin) {
      payload.storageType = settings.storageType || process.env.STORAGE_TYPE || 'local';
      payload.localStoragePath = settings.localStoragePath || process.env.LOCAL_STORAGE_PATH || getUploadsDir();
      payload.s3Bucket = process.env.AWS_S3_BUCKET || 'serverbuket-12';
      payload.s3Region = process.env.AWS_REGION || 'ap-south-1';
      const disk = checkDiskSpace(getUploadsDir());
      payload.diskFreeGB = disk.availableGB;
      payload.diskTotalGB = disk.totalGB;
      payload.diskUsedPct = disk.usedPct;
    }

    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: 'Failed to read settings' });
  }
});

// Settings Modification Endpoint (Protected - Admin only)
app.post('/api/settings', authenticate, requireAdmin, (req, res) => {
  try {
    const { bannerSlideTime, storageType, localStoragePath } = req.body;
    let settings = { bannerSlideTime: 6000 };
    if (fs.existsSync(settingsPath)) {
      try {
        settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      } catch (e) { }
    }
    if (bannerSlideTime) {
      settings.bannerSlideTime = parseInt(bannerSlideTime, 10) || 6000;
    }
    if (storageType) {
      const cleanType = storageType.toLowerCase().trim();
      settings.storageType = cleanType;
      process.env.STORAGE_TYPE = cleanType;
    }
    if (localStoragePath !== undefined) {
      const cleanPath = normalizePlatformPath(localStoragePath || '');
      settings.localStoragePath = cleanPath;
      process.env.LOCAL_STORAGE_PATH = cleanPath;
      if (cleanPath && !fs.existsSync(cleanPath)) {
        try { fs.mkdirSync(cleanPath, { recursive: true }); } catch (e) { }
      }
      if (cleanPath) {
        if (!Array.isArray(settings.extraStoragePaths)) settings.extraStoragePaths = [];
        const resolved = path.resolve(cleanPath);
        if (!settings.extraStoragePaths.includes(resolved)) {
          settings.extraStoragePaths.push(resolved);
        }
      }
    }
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ error: 'Failed to write settings' });
  }
});

const frontendPath = fs.existsSync('/app/frontend') ? '/app/frontend' : path.join(__dirname, '../frontend');
const videoPlayerPath = path.join(frontendPath, 'video-player');

// Ensure uploads directory exists safely without crashing
try {
  const activeUploadsPath = getUploadsDir();
  if (!fs.existsSync(activeUploadsPath)) {
    fs.mkdirSync(activeUploadsPath, { recursive: true });
  }
} catch (e) {
  console.warn('[Storage] Could not create uploads directory:', e.message);
}

// Serve uploads folder for videos, posters, banners, and HLS streams
// Restrict raw uploaded video files, staging chunk directories, and settings.json from direct public download
app.use(['/uploads', '/api/uploads'], (req, res, next) => {
  const reqPath = (req.path || '').toLowerCase();
  if (
    reqPath.startsWith('/raw-') ||
    reqPath.includes('/chunks_') ||
    reqPath.includes('/transcode_') ||
    reqPath === '/settings.json' ||
    reqPath.endsWith('/settings.json') ||
    /\.(mkv|avi|mov)$/i.test(reqPath)
  ) {
    return res.status(403).json({ error: 'Access denied.' });
  }
  next();
});

// Dynamic static resolver across active storage root, custom override roots, and default uploads
function serveFromUploadRoots(subFolder = '') {
  return (req, res, next) => {
    let cleanRel = '';
    try {
      cleanRel = decodeURIComponent(req.path || '').replace(/^[/\\]+/, '');
    } catch (e) {
      return res.status(400).json({ error: 'Invalid path.' });
    }
    if (!cleanRel || cleanRel.includes('..')) return next();
    const roots = getAllUploadRoots();
    for (const root of roots) {
      const baseCheck = path.resolve(subFolder ? path.join(root, subFolder) : root);
      const candidate = path.resolve(baseCheck, cleanRel);
      if (candidate.startsWith(baseCheck + path.sep) && fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory()) {
        return res.sendFile(candidate);
      }
    }
    next();
  };
}

app.use('/uploads', serveFromUploadRoots());
app.use('/api/uploads', serveFromUploadRoots());
app.use('/posters', serveFromUploadRoots('posters'));
app.use('/api/posters', serveFromUploadRoots('posters'));
app.use('/banners', serveFromUploadRoots('banners'));
app.use('/api/banners', serveFromUploadRoots('banners'));
app.use('/assets', express.static(path.join(frontendPath, 'assets')));

// Fallback resolver for image files requested at root (e.g. /1791215324723-abc.jpg)
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const ext = path.extname(req.path).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg'].includes(ext)) return next();

  // If exact file exists inside frontend directory, serve it
  const directFrontendPath = path.join(frontendPath, req.path.replace(/^\//, ''));
  if (fs.existsSync(directFrontendPath) && !fs.statSync(directFrontendPath).isDirectory()) {
    return res.sendFile(directFrontendPath);
  }

  const fileName = path.basename(req.path);
  const currentUploads = getUploadsDir();
  const possiblePaths = [
    path.join(currentUploads, 'posters', fileName),
    path.join(currentUploads, 'banners', fileName),
    path.join(currentUploads, fileName),
    path.join(__dirname, '../uploads/posters', fileName),
    path.join(__dirname, '../uploads/banners', fileName),
    path.join(__dirname, '../uploads', fileName),
    path.join(frontendPath, 'Postes', fileName),
    path.join(frontendPath, 'Horror-poster', fileName),
    path.join(frontendPath, 'assets', 'avatars', fileName),
    path.join(frontendPath, 'assets', 'banners', fileName),
  ];

  const foundPath = possiblePaths.find(p => fs.existsSync(p));
  if (foundPath) {
    return res.sendFile(foundPath);
  }

  // Do not send poster fallback for /assets/ (avatars, banners, etc.) so client onerror can fire if missing
  if (req.path.startsWith('/assets/')) {
    return next();
  }

  // If an image asset is requested but not found, send default poster fallback to prevent console 404s
  const fallbackCandidates = [
    path.join(frontendPath, 'Postes', 'spyfamS3p.jpg'),
    path.join(frontendPath, 'Postes', 'spyfamS3.jpg'),
    path.join(frontendPath, 'Postes', 'infinit-cas11.jpg')
  ];
  const foundFallback = fallbackCandidates.find(p => fs.existsSync(p));
  if (foundFallback) {
    return res.sendFile(foundFallback);
  }
  next();
});

// Clean Video Player Route at '/watch' (e.g. /watch?id=1735&ep=1&t=681)
app.get('/watch', (req, res) => {
  res.sendFile(path.join(videoPlayerPath, 'index.html'));
});

// Serve Video Player static files at '/video-player' path
app.use('/video-player', express.static(videoPlayerPath));

// Serve Static Frontend Site at root path '/'
app.use('/', express.static(frontendPath));

// Error handling middleware (surfaces Multer and upload errors clearly)
app.use((err, req, res, next) => {
  console.error('Unhandled Server Error:', err);
  const errKey = (err && (err.code || err.message || 'unknown')).toString().slice(0, 40);
  discordNotifier.notifyAlert(
    'Unhandled Server Error',
    `\`${req.method} ${req.originalUrl || req.url}\`\n${err ? (err.message || String(err)) : 'Unknown error'}`,
    {
      level: 'error',
      dedupeKey: `express_err:${errKey}`,
      cooldownMs: 60000,
      pingAdmin: true,
      fields: err && err.code ? [{ name: 'Code', value: String(err.code), inline: true }] : [],
    }
  );
  if (err && err.name === 'MulterError') {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ error: `Upload error (${err.code}): ${err.message}` });
  }
  if (err && (err.code === 'ENOSPC' || err.code === 'EACCES' || err.code === 'EROFS')) {
    return res.status(500).json({ error: `Storage disk error (${err.code}): ${err.message}` });
  }
  res.status(err.status || 500).json({ error: err.message || 'Internal server error occurred.' });
});

// Start listening
const server = app.listen(PORT, () => {
  console.log(`🚀 Infinx Streaming API Server running on port ${PORT}`);
});

// Attach real-time Socket.io engine for Public Live Chat and Watch Party
realtimeService.attach(server);

// Configure unlimited/extended timeouts for heavy HLS raw video uploads (prevents ERR_CONNECTION_RESET on 1GB+ uploads)
server.timeout = 0; // Unlimited
server.requestTimeout = 0; // Unlimited
server.keepAliveTimeout = 120000; // 2 minutes
server.headersTimeout = 125000; // 2 minutes

// Automated 48-hour (2 days) storage cleanup job for raw videos, abandoned chunks, and orphaned 0-byte temp files
function cleanupOldUploads() {
  try {
    const { deletedCount, freedMB } = pruneUploadRoots();
    if (deletedCount > 0) {
      console.log(`✅ Automated cleanup finished: Removed ${deletedCount} stale/orphan item(s), freed ~${freedMB} MB disk space.`);
      discordNotifier.notifyAlert(
        'Scheduled Upload Cleanup',
        `Removed **${deletedCount}** stale/orphan item(s), freed ~**${freedMB} MB** disk space.`,
        { level: 'info', dedupeKey: 'cleanup_auto', cooldownMs: 60000 }
      );
    }
  } catch (err) {
    console.error('Error running 2-day upload cleanup job:', err.message);
  }
}

// Run cleanup immediately on server boot, then scheduled every 2 hours
cleanupOldUploads();
setInterval(cleanupOldUploads, 2 * 60 * 60 * 1000);
