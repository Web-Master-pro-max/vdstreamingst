const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const {
  uploadToS3,
  getUploadsDir,
  getAllUploadRoots,
  registerExtraStoragePath,
  normalizePlatformPath,
  moveFileSafe,
  checkDiskSpace,
  pruneUploadRoots,
} = require('../s3');
const { authenticate, requireAdmin } = require('../middleware/auth');
const transcodeQueueManager = require('../services/TranscodeQueueManager');
const discordNotifier = require('../services/discordNotifier');
const redis = require('../redis');

const router = express.Router();
const prisma = new PrismaClient();

function sanitizeFileName(name, fallback = 'file') {
  const cleaned = (name || fallback).replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned.length > 120 ? cleaned.slice(-120) : cleaned;
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (e) { }
}

/**
 * Guard routes against writing into a full disk by rejecting early with HTTP 507.
 */
function ensureDiskSpaceOrReject(res, targetDir, requiredBytes, cleanupFilePath = null) {
  const disk = checkDiskSpace(targetDir, requiredBytes);
  if (!disk.sufficient) {
    if (cleanupFilePath) safeUnlink(cleanupFilePath);
    const reqGB = (requiredBytes / (1024 ** 3)).toFixed(2);
    discordNotifier.notifyAlert(
      'Insufficient Disk Space (HTTP 507)',
      `Rejected upload into \`${targetDir}\`.\nAvailable: **${disk.availableGB} GB** | Required: ~**${reqGB} GB**`,
      { level: 'error', dedupeKey: 'disk_507', cooldownMs: 5 * 60 * 1000, pingAdmin: true }
    );
    res.status(507).json({
      error: `Insufficient server disk space (${disk.availableGB} GB free, need ~${reqGB} GB). Please clean old uploads or expand storage.`
    });
    return false;
  }
  return true;
}

// Multer config for image and video files (posters/banners) - in-memory
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB limit
});

// Multer config for video uploads - disk storage on shared volume
const videoStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    const dir = getUploadsDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    req._videoUploadDir = dir;
    cb(null, dir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const fileName = 'raw-' + uniqueSuffix + path.extname(file.originalname);
    if (req._pendingRawUploads && req._videoUploadDir) {
      req._pendingRawUploads.add(path.join(req._videoUploadDir, fileName));
    }
    cb(null, fileName);
  }
});

const videoUpload = multer({
  storage: videoStorage,
  limits: { fileSize: 5 * 1024 * 1024 * 1024 } // 5GB limit
});

/**
 * Wrap videoUpload.single(fieldName) to unlink 0-byte or partial raw-* temp files
 * immediately when Multer errors (e.g. ENOSPC) or the client aborts mid-upload.
 */
function handleVideoUpload(fieldName) {
  const middleware = videoUpload.single(fieldName);
  return (req, res, next) => {
    req._pendingRawUploads = new Set();
    let cleanedUp = false;
    const cleanupPending = () => {
      if (cleanedUp || !req._pendingRawUploads) return;
      cleanedUp = true;
      for (const filePath of req._pendingRawUploads) {
        safeUnlink(filePath);
      }
      req._pendingRawUploads.clear();
    };
    const onClose = () => {
      if (!res.writableEnded) {
        setImmediate(cleanupPending);
      }
    };
    res.once('close', onClose);
    middleware(req, res, (err) => {
      if (err) {
        res.removeListener('close', onClose);
        cleanupPending();
        return next(err);
      }
      next();
    });
  };
}

// GET /api/admin/shows - Fetch all shows for lists
router.get('/shows', authenticate, requireAdmin, async (req, res) => {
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
    console.error('Error fetching admin shows:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /api/admin/shows - Create new show (Poster S3 upload)
router.post('/shows', authenticate, requireAdmin, imageUpload.fields([{ name: 'poster', maxCount: 1 }, { name: 'banner', maxCount: 1 }]), async (req, res) => {
  try {
    const { title, description, rating, year, runtime, badge, dubsub, categoryIds, isFeatured } = req.body;
    const type = req.body.type || 'series';

    if (!title || !description || !year || !runtime) {
      return res.status(400).json({ error: 'Required fields missing: title, description, year, runtime.' });
    }

    if (!req.files || !req.files['poster']) {
      return res.status(400).json({ error: 'Poster image file is required.' });
    }

    // Upload poster to S3/local
    const posterFile = req.files['poster'][0];
    const posterKey = `posters/${Date.now()}-${sanitizeFileName(posterFile.originalname, 'poster.jpg')}`;
    console.log(`Uploading poster: ${posterKey}...`);
    const posterUrl = await uploadToS3(posterKey, posterFile.buffer, posterFile.mimetype);

    // Upload banner to S3/local if exists
    let bannerUrl = null;
    if (req.files['banner']) {
      const bannerFile = req.files['banner'][0];
      const bannerKey = `banners/${Date.now()}-${sanitizeFileName(bannerFile.originalname, 'banner.jpg')}`;
      bannerUrl = await uploadToS3(bannerKey, bannerFile.buffer, bannerFile.mimetype);
    }

    // Parse category IDs
    let parsedCategoryIds = [];
    if (categoryIds) {
      if (Array.isArray(categoryIds)) {
        parsedCategoryIds = categoryIds.map(id => parseInt(id));
      } else if (typeof categoryIds === 'string') {
        try {
          const parsed = JSON.parse(categoryIds);
          if (Array.isArray(parsed)) {
            parsedCategoryIds = parsed.map(id => parseInt(id));
          } else {
            parsedCategoryIds = [parseInt(parsed)];
          }
        } catch (e) {
          parsedCategoryIds = categoryIds.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id));
        }
      }
    }

    // Create show in DB
    const show = await prisma.show.create({
      data: {
        title,
        description,
        type,
        rating: parseFloat(rating) || 0.0,
        poster: posterUrl,
        banner: bannerUrl,
        year,
        runtime,
        badge: badge || 'HD',
        dubsub: dubsub === 'true' || dubsub === true,
        isFeatured: isFeatured === 'true' || isFeatured === true,
        categories: {
          create: parsedCategoryIds.map(id => ({
            category: { connect: { id } }
          }))
        }
      },
      include: {
        categories: {
          include: { category: true }
        }
      }
    });

    discordNotifier.notifyNewShow(show);
    res.status(201).json(show);
  } catch (error) {
    console.error('Error creating show:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

const episodeUploadHandler = async (req, res) => {
  const uploadedFilePath = req.file ? req.file.path : null;
  try {
    const showId = parseInt(req.params.id || req.body.showId, 10);
    const { title, episodeNumber, description, duration, storageType, localStoragePath } = req.body;
    const cleanTitle = title ? String(title).trim().slice(0, 190) : '';
    const parsedEpNum = parseInt(episodeNumber, 10);

    if (!showId || isNaN(showId)) {
      safeUnlink(uploadedFilePath);
      return res.status(400).json({ error: 'Valid Show ID is required.' });
    }

    if (!cleanTitle || isNaN(parsedEpNum) || parsedEpNum < 1) {
      safeUnlink(uploadedFilePath);
      return res.status(400).json({ error: 'Valid title and episode number are required.' });
    }

    const show = await prisma.show.findUnique({ where: { id: showId } });
    if (!show) {
      safeUnlink(uploadedFilePath);
      return res.status(404).json({ error: 'Show not found.' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'Source video file is required.' });
    }

    const rawVideoPath = req.file.path; // Local disk path in shared volume
    if (req._pendingRawUploads) req._pendingRawUploads.delete(rawVideoPath);

    const requiredTranscodeBytes = Math.max(512 * 1024 * 1024, Math.round((req.file.size || 0) * 1.15));
    if (!ensureDiskSpaceOrReject(res, path.dirname(rawVideoPath), requiredTranscodeBytes, rawVideoPath)) {
      return;
    }

    const effectiveStorageType = (storageType || process.env.STORAGE_TYPE || 'local').toLowerCase().trim();
    const effectiveLocalPath = normalizePlatformPath(localStoragePath || process.env.LOCAL_STORAGE_PATH || '');
    if (effectiveStorageType !== 's3' && effectiveLocalPath) {
      registerExtraStoragePath(effectiveLocalPath);
    }

    // Create episode record in DB with PENDING transcodeStatus
    const episode = await prisma.episode.create({
      data: {
        showId,
        title: cleanTitle,
        episodeNumber: parsedEpNum,
        description: description || '',
        duration: duration ? String(duration).slice(0, 190) : '',
        transcodeStatus: 'PENDING',
        stageDetails: JSON.stringify({
          storageType: effectiveStorageType,
          uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
          transcoding: { percent: 0, speed: '0x', eta: 0, status: 'PENDING' },
          uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'PENDING' }
        })
      }
    });

    const s3FolderKey = `videos/show_${showId}/ep_${episode.id}/`;

    // Tag raw file with episodeId for reliable recovery, sync, and retry
    const cleanOrigName = sanitizeFileName(req.file.originalname, 'video.mp4');
    const dedicatedFileName = `raw-${Date.now()}-ep_${episode.id}-${cleanOrigName}`;
    const dedicatedFilePath = path.join(path.dirname(rawVideoPath), dedicatedFileName);
    try {
      if (fs.existsSync(rawVideoPath)) {
        moveFileSafe(rawVideoPath, dedicatedFilePath);
      }
    } catch (e) { }
    const activeRawPath = fs.existsSync(dedicatedFilePath) ? dedicatedFilePath : rawVideoPath;

    const useExternalWorker = String(process.env.USE_EXTERNAL_WORKER || '').toLowerCase() === 'true';

    if (useExternalWorker && redis.status === 'ready') {
      await redis.lpush('transcode_tasks', JSON.stringify({
        episodeId: episode.id,
        showId: showId,
        showTitle: show.title,
        episodeNumber: episode.episodeNumber,
        sourceVideoPath: activeRawPath,
        s3FolderKey: s3FolderKey,
        storageType: effectiveStorageType,
        localStoragePath: effectiveLocalPath,
      }));
      console.log(`[Admin Upload] Dispatched Episode ${episode.id} to external Redis worker.`);
    } else {
      console.log(`[Admin Upload] Enqueueing Episode ${episode.id} into TranscodeQueueManager...`);
      transcodeQueueManager.enqueueJob({
        episodeId: episode.id,
        showId: showId,
        rawVideoPath: activeRawPath,
        s3FolderKey: s3FolderKey,
        storageType: effectiveStorageType,
        localStoragePath: effectiveLocalPath,
      });
    }

    res.status(201).json({
      message: 'Episode created and transcoding dispatched.',
      episode,
    });
  } catch (error) {
    safeUnlink(uploadedFilePath);
    console.error('Error uploading episode:', error);
    res.status(500).json({ error: error.message || 'Internal server error.' });
  }
};

// POST /api/admin/shows/:id/episodes - Add episode & upload raw video file (REST Path)
router.post('/shows/:id/episodes', authenticate, requireAdmin, handleVideoUpload('video'), episodeUploadHandler);

// POST /api/admin/upload-episode-video - Add episode & upload raw video file (Frontend Path Alias)
router.post('/upload-episode-video', authenticate, requireAdmin, handleVideoUpload('video'), episodeUploadHandler);

// GET /api/admin/upload-chunk-status - Check already uploaded chunk indices for resumability
router.get('/upload-chunk-status', authenticate, requireAdmin, (req, res) => {
  try {
    const { uploadId } = req.query;
    if (!uploadId) {
      return res.status(400).json({ error: 'uploadId is required.' });
    }

    const activeUploadsDir = getUploadsDir();
    const safeUploadId = String(uploadId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 140);
    const chunksDir = path.join(activeUploadsDir, `chunks_${safeUploadId}`);

    if (!fs.existsSync(chunksDir)) {
      return res.json({ uploadedChunks: [] });
    }

    const files = fs.readdirSync(chunksDir);
    const uploadedChunks = files
      .filter(f => /^chunk_\d+$/.test(f))
      .map(f => parseInt(f.replace('chunk_', ''), 10))
      .filter(n => !isNaN(n));

    return res.json({ uploadedChunks });
  } catch (error) {
    console.error('Error getting chunk status:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /api/admin/upload-chunk - Upload individual chunk with resume support
router.post('/upload-chunk', authenticate, requireAdmin, handleVideoUpload('chunk'), (req, res) => {
  try {
    const { uploadId, chunkIndex } = req.body;
    if (!uploadId || chunkIndex === undefined || !/^\d+$/.test(String(chunkIndex).trim()) || !req.file) {
      if (req.file && req.file.path) {
        if (req._pendingRawUploads) req._pendingRawUploads.delete(req.file.path);
        safeUnlink(req.file.path);
      }
      return res.status(400).json({ error: 'Valid uploadId, numeric chunkIndex, and chunk file are required.' });
    }

    const parsedChunkIndex = parseInt(String(chunkIndex).trim(), 10);
    const activeUploadsDir = getUploadsDir();
    if (!ensureDiskSpaceOrReject(res, activeUploadsDir, 512 * 1024 * 1024, req.file.path)) {
      if (req._pendingRawUploads) req._pendingRawUploads.delete(req.file.path);
      return;
    }
    const safeUploadId = String(uploadId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 140);
    const chunksDir = path.join(activeUploadsDir, `chunks_${safeUploadId}`);

    if (!fs.existsSync(chunksDir)) {
      fs.mkdirSync(chunksDir, { recursive: true });
    }

    const targetChunkPath = path.join(chunksDir, `chunk_${parsedChunkIndex}`);
    moveFileSafe(req.file.path, targetChunkPath);
    if (req._pendingRawUploads) req._pendingRawUploads.delete(req.file.path);

    return res.json({ success: true, chunkIndex: parsedChunkIndex });
  } catch (error) {
    if (req.file && req.file.path) safeUnlink(req.file.path);
    console.error('Error saving chunk:', error);
    res.status(500).json({ error: error.message || 'Failed to save chunk.' });
  }
});

// Stream reassemble chunks to disk safely with backpressure and clean FD closure on Windows/Linux
async function reassembleChunks(chunksDir, totalChunks, finalRawPath) {
  const writeStream = fs.createWriteStream(finalRawPath);
  const streamFinished = new Promise((resolve, reject) => {
    writeStream.on('finish', resolve);
    writeStream.on('error', reject);
  });

  try {
    for (let index = 0; index < totalChunks; index++) {
      const cPath = path.join(chunksDir, `chunk_${index}`);
      if (!fs.existsSync(cPath)) {
        throw new Error(`Missing chunk ${index} of ${totalChunks}`);
      }

      const readStream = fs.createReadStream(cPath);
      try {
        for await (const data of readStream) {
          if (!writeStream.write(data)) {
            await new Promise((resolve, reject) => {
              const onDrain = () => { cleanup(); resolve(); };
              const onErr = (err) => { cleanup(); reject(err); };
              const cleanup = () => {
                writeStream.removeListener('drain', onDrain);
                writeStream.removeListener('error', onErr);
              };
              writeStream.once('drain', onDrain);
              writeStream.once('error', onErr);
            });
          }
        }
      } finally {
        readStream.destroy();
      }
      safeUnlink(cPath);
    }

    writeStream.end();
    await streamFinished;
  } catch (err) {
    writeStream.destroy();
    safeUnlink(finalRawPath);
    throw err;
  }
}

// POST /api/admin/upload-chunk-finalize - Reassemble all chunks into final raw video & trigger transcoding
router.post('/upload-chunk-finalize', authenticate, requireAdmin, async (req, res) => {
  try {
    const { uploadId, showId, title, episodeNumber, description, duration, totalChunks, fileName, storageType, localStoragePath } = req.body;
    const cleanTitle = title ? String(title).trim().slice(0, 190) : '';
    const parsedShowId = parseInt(showId, 10);
    const parsedEpNum = parseInt(episodeNumber, 10);
    const parsedTotalChunks = parseInt(totalChunks, 10);

    if (!uploadId || isNaN(parsedShowId) || !cleanTitle || isNaN(parsedEpNum) || parsedEpNum < 1 || isNaN(parsedTotalChunks) || parsedTotalChunks < 1) {
      return res.status(400).json({ error: 'Missing or invalid parameters for upload finalization.' });
    }

    // Verify show exists BEFORE consuming/deleting chunks
    const show = await prisma.show.findUnique({ where: { id: parsedShowId } });
    if (!show) {
      return res.status(404).json({ error: 'Show not found.' });
    }

    const activeUploadsDir = getUploadsDir();
    const safeUploadId = String(uploadId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 140);
    const chunksDir = path.join(activeUploadsDir, `chunks_${safeUploadId}`);

    if (!fs.existsSync(chunksDir)) {
      return res.status(404).json({ error: 'Chunk folder not found. Please upload chunks again.' });
    }

    let totalChunkBytes = 0;
    for (let i = 0; i < parsedTotalChunks; i++) {
      const cPath = path.join(chunksDir, `chunk_${i}`);
      if (!fs.existsSync(cPath)) {
        return res.status(400).json({ error: `Missing chunk ${i} of ${parsedTotalChunks}. Please resume upload.` });
      }
      try {
        totalChunkBytes += fs.statSync(cPath).size;
      } catch (_) { }
    }

    const requiredFinalizeBytes = Math.max(512 * 1024 * 1024, Math.round(totalChunkBytes * 1.15));
    if (!ensureDiskSpaceOrReject(res, activeUploadsDir, requiredFinalizeBytes)) {
      return;
    }

    const cleanFileName = sanitizeFileName(fileName, 'video.mkv');
    const finalRawFileName = `raw-${Date.now()}-${cleanFileName}`;
    const finalRawPath = path.join(activeUploadsDir, finalRawFileName);

    // Reassemble chunks safely
    await reassembleChunks(chunksDir, parsedTotalChunks, finalRawPath);

    try {
      fs.rmSync(chunksDir, { recursive: true, force: true });
    } catch (e) { }

    const effectiveStorageType = (storageType || process.env.STORAGE_TYPE || 'local').toLowerCase().trim();
    const effectiveLocalPath = normalizePlatformPath(localStoragePath || process.env.LOCAL_STORAGE_PATH || '');
    if (effectiveStorageType !== 's3' && effectiveLocalPath) {
      registerExtraStoragePath(effectiveLocalPath);
    }

    const episode = await prisma.episode.create({
      data: {
        showId: parsedShowId,
        title: cleanTitle,
        episodeNumber: parsedEpNum,
        description: description || '',
        duration: duration ? String(duration).slice(0, 190) : '',
        transcodeStatus: 'PENDING',
        stageDetails: JSON.stringify({
          storageType: effectiveStorageType,
          uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
          transcoding: { percent: 0, speed: '0x', eta: 0, status: 'PENDING' },
          uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'PENDING' }
        })
      }
    });

    const s3FolderKey = `videos/show_${parsedShowId}/ep_${episode.id}/`;

    // Rename raw video file to include episodeId for reliable recovery, sync, and retry
    const dedicatedRawFileName = `raw-${Date.now()}-ep_${episode.id}-${cleanFileName}`;
    const dedicatedRawPath = path.join(activeUploadsDir, dedicatedRawFileName);
    try {
      if (fs.existsSync(finalRawPath)) {
        moveFileSafe(finalRawPath, dedicatedRawPath);
      }
    } catch (e) { }
    const activeRawPath = fs.existsSync(dedicatedRawPath) ? dedicatedRawPath : finalRawPath;

    const useExternalWorker = String(process.env.USE_EXTERNAL_WORKER || '').toLowerCase() === 'true';

    if (useExternalWorker && redis.status === 'ready') {
      await redis.lpush('transcode_tasks', JSON.stringify({
        episodeId: episode.id,
        showId: parsedShowId,
        showTitle: show.title,
        episodeNumber: episode.episodeNumber,
        sourceVideoPath: activeRawPath,
        s3FolderKey: s3FolderKey,
        storageType: effectiveStorageType,
        localStoragePath: effectiveLocalPath,
      }));
      console.log(`[Admin Chunk Finalize] Dispatched Episode ${episode.id} to external Redis worker.`);
    } else {
      console.log(`[Admin Chunk Finalize] Enqueueing Episode ${episode.id} into TranscodeQueueManager...`);
      transcodeQueueManager.enqueueJob({
        episodeId: episode.id,
        showId: parsedShowId,
        rawVideoPath: activeRawPath,
        s3FolderKey: s3FolderKey,
        storageType: effectiveStorageType,
        localStoragePath: effectiveLocalPath,
      });
    }

    return res.status(201).json({
      message: 'Resumable upload finalized! Episode created and transcoding started.',
      episode,
    });
  } catch (error) {
    console.error('Error finalizing chunked upload:', error);
    res.status(500).json({ error: error.message || 'Internal server error finalizing upload.' });
  }
});

// GET /api/admin/tasks - Retrieve transcode statuses
router.get('/tasks', authenticate, requireAdmin, async (req, res) => {
  try {
    const episodes = await prisma.episode.findMany({
      where: {
        transcodeStatus: { in: ['PENDING', 'PROCESSING', 'PAUSED', 'FAILED', 'COMPLETED'] }
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        show: {
          select: { title: true }
        }
      },
      take: 50
    });

    // Auto-heal only for truly ORPHANED episodes:
    // If an episode has been abandoned (updatedAt > 15 minutes ago), not running in queue,
    // AND master.m3u8 ACTUALLY exists on disk in local storage, only then mark COMPLETED.
    const uploadRoots = getAllUploadRoots();
    const now = Date.now();
    for (const ep of episodes) {
      const isJobRunning = transcodeQueueManager.currentJob && String(transcodeQueueManager.currentJob.episodeId) === String(ep.id);
      const isRecentlyActive = (now - new Date(ep.updatedAt).getTime()) < (15 * 60 * 1000); // updated in last 15 mins

      // Do NOT touch episodes that are actively running or recently updated by a worker
      if (isJobRunning || isRecentlyActive) {
        continue;
      }

      // Only heal orphaned jobs that are stuck in PROCESSING or PENDING
      if (ep.transcodeStatus === 'PROCESSING' || ep.transcodeStatus === 'PENDING') {
        const cleanKey = `videos/show_${ep.showId}/ep_${ep.id}`;
        const foundMaster = uploadRoots.some(root => fs.existsSync(path.join(root, cleanKey, 'master.m3u8')));

        // Only mark COMPLETED if master.m3u8 ACTUALLY exists on disk
        if (foundMaster) {
          const resolvedUrl = `/uploads/${cleanKey}/master.m3u8`;
          ep.transcodeStatus = 'COMPLETED';
          ep.videoUrl = resolvedUrl;
          if (prisma.episode.fields && prisma.episode.fields.localUrl) {
            ep.localUrl = resolvedUrl;
          }

          const completedStageDetails = JSON.stringify({
            storageType: 'local',
            uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
            transcoding: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
            uploadS3: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' }
          });
          ep.stageDetails = completedStageDetails;

          prisma.episode.update({
            where: { id: ep.id },
            data: {
              transcodeStatus: 'COMPLETED',
              videoUrl: resolvedUrl,
              stageDetails: completedStageDetails
            }
          }).catch(e => console.warn(`[Tasks Auto-Heal] Ep #${ep.id}:`, e.message));
          discordNotifier.notifyTranscodeUpdate({
            episodeId: ep.id,
            showId: ep.showId,
            showTitle: ep.show?.title,
            episodeNumber: ep.episodeNumber,
            status: 'COMPLETED',
            storageType: 'local',
            videoUrl: resolvedUrl,
            stageDetails: completedStageDetails,
            note: 'Auto-healed orphaned episode (master.m3u8 found on disk)',
            source: 'auto-heal',
          });
          discordNotifier.notifyEpisodeReleased(ep, ep.show);
        }
      }
    }

    res.json(episodes);
  } catch (error) {
    console.error('Error getting tasks:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /api/admin/tasks/:id/complete - Force complete or sync status for a stuck task
router.post('/tasks/:id/complete', authenticate, requireAdmin, async (req, res) => {
  try {
    const episodeId = parseInt(req.params.id);
    const episode = await prisma.episode.findUnique({
      where: { id: episodeId },
      include: { show: true }
    });

    if (!episode) {
      return res.status(404).json({ error: 'Episode not found.' });
    }

    const uploadRoots = getAllUploadRoots();
    const cleanKey = `videos/show_${episode.showId}/ep_${episode.id}`;
    const hasLocalMaster = uploadRoots.some(root => fs.existsSync(path.join(root, cleanKey, 'master.m3u8')));

    let resolvedUrl = episode.videoUrl;
    if (!resolvedUrl || !resolvedUrl.includes('master.m3u8')) {
      if (hasLocalMaster) {
        resolvedUrl = `/uploads/${cleanKey}/master.m3u8`;
      } else {
        const bucket = process.env.AWS_S3_BUCKET || 'serverbuket-12';
        const region = process.env.AWS_REGION || 'ap-south-1';
        resolvedUrl = `https://${bucket}.s3.${region}.amazonaws.com/${cleanKey}/master.m3u8`;
      }
    }

    const isS3 = resolvedUrl.includes('amazonaws.com');
    const completedStageDetails = JSON.stringify({
      uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
      transcoding: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
      uploadS3: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' }
    });

    const updateData = {
      transcodeStatus: 'COMPLETED',
      videoUrl: resolvedUrl,
      s3Url: isS3 ? resolvedUrl : episode.s3Url,
      stageDetails: completedStageDetails
    };
    if (prisma.episode.fields && prisma.episode.fields.localUrl) {
      updateData.localUrl = !isS3 ? resolvedUrl : episode.localUrl;
    }

    let updated;
    try {
      updated = await prisma.episode.update({
        where: { id: episodeId },
        data: updateData
      });
    } catch (err) {
      if (updateData.localUrl && err.message && err.message.includes('localUrl')) {
        delete updateData.localUrl;
        updated = await prisma.episode.update({
          where: { id: episodeId },
          data: updateData
        });
      } else {
        throw err;
      }
    }

    discordNotifier.notifyTranscodeUpdate({
      episodeId: updated.id,
      showId: updated.showId,
      showTitle: episode.show?.title,
      episodeNumber: updated.episodeNumber,
      status: 'COMPLETED',
      storageType: isS3 ? 's3' : 'local',
      videoUrl: updated.videoUrl,
      stageDetails: updated.stageDetails,
      note: 'Force-completed by admin',
      source: 'admin',
    });
    discordNotifier.notifyEpisodeReleased(updated, episode.show);

    res.json({ success: true, message: 'Episode marked as COMPLETED successfully.', episode: updated });
  } catch (error) {
    console.error('Error completing task:', error);
    res.status(500).json({ error: 'Internal server error completing task.' });
  }
});

// POST /api/admin/tasks/:id/retry - Retry a failed transcode task
router.post('/tasks/:id/retry', authenticate, requireAdmin, async (req, res) => {
  try {
    const episodeId = parseInt(req.params.id);
    const episode = await prisma.episode.findUnique({
      where: { id: episodeId },
      include: { show: true }
    });

    if (!episode) {
      return res.status(404).json({ error: 'Episode not found.' });
    }

    // Find raw source video file across upload roots specifically for this episode
    const uploadRoots = getAllUploadRoots();
    let rawVideoPath = null;

    for (const rootDir of uploadRoots) {
      if (!fs.existsSync(rootDir)) continue;
      const files = fs.readdirSync(rootDir);
      // Priority 1: Match files explicitly tagged with this episodeId
      let matchFile = files.find(f =>
        f.startsWith('raw-') && (
          f.includes(`ep_${episodeId}-`) ||
          f.includes(`ep_${episodeId}_`) ||
          f.includes(`ep_${episodeId}.`) ||
          f.includes(`_${episodeId}_`) ||
          f.includes(`_${episodeId}.`)
        )
      );
      // Priority 2: Untagged raw files (do NOT steal files explicitly tagged with another ep_<otherId>)
      if (!matchFile) {
        const untaggedRawFiles = files.filter(f => f.startsWith('raw-') && !/ep_\d+/.test(f));
        if (untaggedRawFiles.length === 1) {
          matchFile = untaggedRawFiles[0];
        }
      }
      if (matchFile) {
        rawVideoPath = path.join(rootDir, matchFile);
        break;
      }

      // Also check legacy folder path
      const legacyPath = path.join(rootDir, 'temp_raw', `raw_show_${episode.showId}_ep_${episode.id}.mp4`);
      if (fs.existsSync(legacyPath)) {
        rawVideoPath = legacyPath;
        break;
      }
    }

    if (!rawVideoPath || !fs.existsSync(rawVideoPath)) {
      return res.status(400).json({ error: 'Source raw video file not found in uploads folder. Please re-upload the episode video.' });
    }

    const rawStats = fs.statSync(rawVideoPath);
    const requiredRetryBytes = Math.max(512 * 1024 * 1024, Math.round(rawStats.size * 1.15));
    if (!ensureDiskSpaceOrReject(res, path.dirname(rawVideoPath), requiredRetryBytes)) {
      return;
    }

    const s3FolderKey = `videos/show_${episode.showId}/ep_${episode.id}/`;
    const effectiveStorageType = (process.env.STORAGE_TYPE || 'local').toLowerCase().trim();
    const effectiveLocalPath = normalizePlatformPath(process.env.LOCAL_STORAGE_PATH || '');

    // Reset status to PROCESSING with reset stageDetails
    const updatedEpisode = await prisma.episode.update({
      where: { id: episodeId },
      data: {
        transcodeStatus: 'PROCESSING',
        stageDetails: JSON.stringify({
          storageType: effectiveStorageType,
          uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
          transcoding: { percent: 0.1, speed: '1.0x', eta: 0, status: 'PROCESSING' },
          uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'PENDING' }
        })
      }
    });

    const useExternalWorker = String(process.env.USE_EXTERNAL_WORKER || '').toLowerCase() === 'true';

    if (useExternalWorker && redis.status === 'ready') {
      await redis.lpush('transcode_tasks', JSON.stringify({
        episodeId: episode.id,
        showId: episode.showId,
        showTitle: episode.show ? episode.show.title : `Show #${episode.showId}`,
        episodeNumber: episode.episodeNumber,
        sourceVideoPath: rawVideoPath,
        s3FolderKey: s3FolderKey,
        storageType: effectiveStorageType,
        localStoragePath: effectiveLocalPath,
      }));
    } else {
      console.log(`[Admin Retry] Enqueueing Episode ${episode.id} into TranscodeQueueManager...`);
      transcodeQueueManager.enqueueJob({
        episodeId: episode.id,
        showId: episode.showId,
        rawVideoPath: rawVideoPath,
        s3FolderKey: s3FolderKey,
        storageType: effectiveStorageType,
        localStoragePath: effectiveLocalPath,
      });
    }

    discordNotifier.notifyAudit(
      'Transcode Task Retried',
      `Retrying **${episode.show ? episode.show.title : `Show #${episode.showId}`}** — Ep ${episode.episodeNumber} (#${episode.id}).`,
      { color: discordNotifier.COLORS.AMBER }
    );

    return res.json({
      message: 'Transcode task queued for retry.',
      episode: updatedEpisode
    });
  } catch (error) {
    console.error('Error retrying task:', error);
    res.status(500).json({ error: 'Internal server error attempting retry.' });
  }
});

// POST /api/admin/tasks/:id/pause - Pause a transcoding task
router.post('/tasks/:id/pause', authenticate, requireAdmin, async (req, res) => {
  try {
    const result = await transcodeQueueManager.pauseJob(req.params.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/tasks/:id/resume - Resume a paused transcoding task
router.post('/tasks/:id/resume', authenticate, requireAdmin, async (req, res) => {
  try {
    const result = await transcodeQueueManager.resumeJob(req.params.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/tasks/:id/stop - Stop/cancel a running or queued transcoding task
router.post('/tasks/:id/stop', authenticate, requireAdmin, async (req, res) => {
  try {
    const result = await transcodeQueueManager.stopJob(req.params.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/tasks/:id - Delete a transcoding task & episode
router.delete('/tasks/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const result = await transcodeQueueManager.deleteJob(req.params.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/shows/:id - Delete a show and all its episodes
router.delete('/shows/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const showId = parseInt(req.params.id);

    // First delete episodes associated with the show
    await prisma.episode.deleteMany({
      where: { showId }
    });

    // Delete categories links
    await prisma.categoryOnShow.deleteMany({
      where: { showId }
    });

    // Finally, delete the show itself
    await prisma.show.delete({
      where: { id: showId }
    });

    discordNotifier.notifyAudit('Show Deleted', `Show #${showId} and all its episodes were deleted.`, {
      color: discordNotifier.COLORS.RED,
      fields: [{ name: 'Admin', value: `User #${req.user.id}`, inline: true }],
    });

    res.json({ message: 'Show and all its episodes deleted successfully.' });
  } catch (error) {
    console.error('Error deleting show:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /api/admin/episodes/manual - Add episode manually without raw video upload
router.post('/episodes/manual', authenticate, requireAdmin, async (req, res) => {
  try {
    const { showId, title, episodeNumber, description, duration, videoUrl, s3Url, localUrl, transcodeStatus } = req.body;

    if (!showId || !title || !episodeNumber) {
      return res.status(400).json({ error: 'Show ID, title, and episode number are required.' });
    }

    const parsedShowId = parseInt(showId, 10);
    const parsedEpNum = parseInt(episodeNumber, 10);

    const show = await prisma.show.findUnique({ where: { id: parsedShowId } });
    if (!show) {
      return res.status(404).json({ error: 'Show not found.' });
    }

    const cleanS3 = s3Url && s3Url.trim() ? s3Url.trim() : null;
    const cleanLocal = localUrl && localUrl.trim() ? localUrl.trim() : null;
    const effectiveVideoUrl = videoUrl && videoUrl.trim() ? videoUrl.trim() : (cleanLocal || cleanS3 || null);
    const status = transcodeStatus || (effectiveVideoUrl ? 'COMPLETED' : 'PENDING');

    const episode = await prisma.episode.create({
      data: {
        showId: parsedShowId,
        title,
        episodeNumber: parsedEpNum,
        description: description || '',
        duration: duration || '',
        videoUrl: effectiveVideoUrl,
        s3Url: cleanS3,
        localUrl: cleanLocal,
        transcodeStatus: status,
        stageDetails: JSON.stringify({
          uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
          transcoding: { percent: effectiveVideoUrl ? 100 : 0, speed: 'Done', eta: 0, status: effectiveVideoUrl ? 'COMPLETED' : 'PENDING' },
          uploadS3: { percent: effectiveVideoUrl ? 100 : 0, speed: 'Done', eta: 0, status: effectiveVideoUrl ? 'COMPLETED' : 'PENDING' }
        })
      }
    });

    if (status === 'COMPLETED' || effectiveVideoUrl) {
      discordNotifier.notifyEpisodeReleased(episode, show);
    }

    res.status(201).json({ message: 'Episode created manually successfully.', episode });
  } catch (error) {
    console.error('Error creating episode manually:', error);
    res.status(500).json({ error: 'Internal server error creating episode.' });
  }
});

// POST /api/admin/clean-uploads - Manual trigger to purge stale raw files, temp chunks > 2 days old, & 0-byte orphans
router.post('/clean-uploads', authenticate, requireAdmin, (req, res) => {
  try {
    const uploadRoots = getAllUploadRoots();
    if (uploadRoots.length === 0) {
      return res.json({ message: 'Uploads directory is empty.', deletedCount: 0, freedMB: 0 });
    }

    const { deletedCount, freedMB } = pruneUploadRoots();
    discordNotifier.notifyAlert(
      'Manual Upload Cleanup',
      `Removed **${deletedCount}** stale/orphan item(s), freed ~**${freedMB} MB** disk space.`,
      { level: 'info' }
    );
    return res.json({
      message: `Storage cleanup complete. Removed ${deletedCount} stale/orphan item(s), freed ~${freedMB} MB.`,
      deletedCount,
      freedMB
    });
  } catch (err) {
    console.error('Manual cleanup error:', err);
    res.status(500).json({ error: 'Internal server error performing storage cleanup.' });
  }
});

// DELETE /api/admin/episodes/:id - Delete a single episode
router.delete('/episodes/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const episodeId = parseInt(req.params.id);

    await prisma.episode.delete({
      where: { id: episodeId }
    });

    discordNotifier.notifyAudit('Episode Deleted', `Episode #${episodeId} was deleted.`, {
      color: discordNotifier.COLORS.RED,
      fields: [{ name: 'Admin', value: `User #${req.user.id}`, inline: true }],
    });

    res.json({ message: 'Episode deleted successfully.' });
  } catch (error) {
    console.error('Error deleting episode:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// =========================================================================
// HOMEPAGE CAROUSEL BANNER & SPOTLIGHT CUSTOMIZER
// Supports both Anime (LunarX / AniList) and Local Database Shows.
// Slide #1 is permanently reserved for the designated Spotlight Banner.
// =========================================================================
const CAROUSEL_BANNERS_FILE = path.join(__dirname, '../data/carousel_banners.json');

async function getStoredBanners() {
  try {
    if (fs.existsSync(CAROUSEL_BANNERS_FILE)) {
      const content = fs.readFileSync(CAROUSEL_BANNERS_FILE, 'utf8');
      if (content && content.trim()) {
        const parsed = JSON.parse(content);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    }
  } catch (e) {
    console.error('Error reading carousel_banners.json:', e);
  }

  // Auto-initialize from existing featured shows in Prisma database if file doesn't exist
  try {
    const featuredShows = await prisma.show.findMany({
      where: { isFeatured: true },
      take: 10,
      orderBy: { rating: 'desc' }
    });

    if (featuredShows.length > 0) {
      const initial = featuredShows.map((show, idx) => ({
        id: `show-${show.id}`,
        type: 'show',
        showId: show.id,
        anilistId: null,
        title: show.title,
        description: show.description || '',
        poster: show.poster || '',
        banner: show.banner || show.poster || '',
        rating: show.rating ? String(show.rating) : '9.8',
        year: show.year ? String(show.year) : '2024',
        badge: show.badge || '4K UHD',
        isSpotlight: idx === 0, // Reserve first slide as Spotlight
        isLunar: false,
        createdAt: new Date().toISOString()
      }));
      saveStoredBanners(initial);
      return initial;
    }
  } catch (e) {
    console.error('Error auto-initializing banners from prisma:', e);
  }

  return [];
}

function saveStoredBanners(banners) {
  try {
    const dir = path.dirname(CAROUSEL_BANNERS_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tempFile = path.join(dir, `carousel_banners_${Date.now()}_${Math.random().toString(36).substring(2)}.tmp`);
    fs.writeFileSync(tempFile, JSON.stringify(banners, null, 2), 'utf8');
    fs.renameSync(tempFile, CAROUSEL_BANNERS_FILE);
    return true;
  } catch (e) {
    console.error('Error saving carousel_banners.json:', e);
    return false;
  }
}

function normalizeSpotlightBannerOrder(banners) {
  if (!Array.isArray(banners) || banners.length === 0) return [];

  // Find designated spotlight banner
  const spotlightIdx = banners.findIndex(b => b.isSpotlight);

  if (spotlightIdx > 0) {
    // Move the designated spotlight banner to position 0 (Slide #1)
    const [spotlightItem] = banners.splice(spotlightIdx, 1);
    banners.unshift(spotlightItem);
  } else if (spotlightIdx === -1) {
    // If none explicitly marked, the first slide is reserved as Spotlight!
    banners[0].isSpotlight = true;
  }

  // Ensure ONLY index 0 has isSpotlight = true
  banners.forEach((b, idx) => {
    b.isSpotlight = (idx === 0);
  });

  return banners;
}

// GET /api/admin/banners - Get all active carousel slides
router.get(['/banners', '/shows/banners'], authenticate, requireAdmin, async (req, res) => {
  try {
    let banners = await getStoredBanners();
    banners = normalizeSpotlightBannerOrder(banners);
    res.json({ banners });
  } catch (error) {
    console.error('Error fetching admin banners:', error);
    res.status(500).json({ error: 'Failed to fetch banner slides' });
  }
});

// POST /api/admin/banners - Add or update a carousel banner (Anime or Local Show)
router.post(['/banners', '/shows/banners'], authenticate, requireAdmin, imageUpload.fields([{ name: 'banner', maxCount: 1 }, { name: 'poster', maxCount: 1 }]), async (req, res) => {
  try {
    const {
      id: existingId,
      type = 'anime',
      anilistId,
      showId,
      title,
      description,
      poster: posterUrlParam,
      banner: bannerUrlParam,
      rating,
      year,
      badge,
      isSpotlight
    } = req.body;

    const isSpotlightBool = isSpotlight === true || isSpotlight === 'true' || isSpotlight === '1';

    let finalBannerUrl = bannerUrlParam || null;
    if (req.files && req.files['banner'] && req.files['banner'][0]) {
      const bannerFile = req.files['banner'][0];
      const bannerKey = `banners/${Date.now()}-${sanitizeFileName(bannerFile.originalname, 'banner.jpg')}`;
      finalBannerUrl = await uploadToS3(bannerKey, bannerFile.buffer, bannerFile.mimetype);
    }

    let finalPosterUrl = posterUrlParam || null;
    if (req.files && req.files['poster'] && req.files['poster'][0]) {
      const posterFile = req.files['poster'][0];
      const posterKey = `posters/${Date.now()}-${sanitizeFileName(posterFile.originalname, 'poster.jpg')}`;
      finalPosterUrl = await uploadToS3(posterKey, posterFile.buffer, posterFile.mimetype);
    }

    let banners = await getStoredBanners();

    // Determine banner ID
    const bannerId = existingId || (type === 'anime' && anilistId ? `anime-${anilistId}` : (type === 'show' && showId ? `show-${showId}` : `banner-${Date.now()}`));

    // Check if banner already exists
    const existingIndex = banners.findIndex(b => b.id === bannerId || (type === 'anime' && anilistId && b.anilistId == anilistId) || (type === 'show' && showId && b.showId == showId));

    const bannerData = {
      id: bannerId,
      type: type === 'show' ? 'show' : 'anime',
      anilistId: anilistId ? parseInt(anilistId, 10) : null,
      showId: showId ? parseInt(showId, 10) : null,
      title: title || 'Untitled Presentation',
      description: description || '',
      poster: finalPosterUrl || (existingIndex >= 0 ? banners[existingIndex].poster : ''),
      banner: finalBannerUrl || (existingIndex >= 0 ? banners[existingIndex].banner : (finalPosterUrl || '')),
      rating: rating ? String(rating) : '9.8',
      year: year ? String(year) : '2025',
      badge: badge || (type === 'show' ? '4K UHD' : 'SIMULCAST'),
      isSpotlight: isSpotlightBool,
      isLunar: type === 'anime',
      updatedAt: new Date().toISOString()
    };

    if (existingIndex >= 0) {
      banners[existingIndex] = { ...banners[existingIndex], ...bannerData };
    } else {
      bannerData.createdAt = new Date().toISOString();
      if (isSpotlightBool) {
        banners.unshift(bannerData);
      } else {
        banners.push(bannerData);
      }
    }

    banners = normalizeSpotlightBannerOrder(banners);
    saveStoredBanners(banners);

    if (bannerData.isSpotlight && banners.length > 0 && banners[0].id === bannerData.id) {
      discordNotifier.notifySpotlightBanner(banners[0]);
    }

    // If local show, sync with Prisma
    if (type === 'show' && showId) {
      try {
        await prisma.show.update({
          where: { id: parseInt(showId, 10) },
          data: {
            isFeatured: true,
            banner: finalBannerUrl || undefined
          }
        });
      } catch (e) { }
    }

    res.json({ message: 'Banner saved successfully', banner: bannerData, banners });
  } catch (error) {
    console.error('Error creating/updating banner:', error);
    res.status(500).json({ error: error.message || 'Failed to save banner' });
  }
});

// DELETE /api/admin/banners/:id - Remove a banner slide
router.delete(['/banners/:id', '/shows/banners/:id'], authenticate, requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    let banners = await getStoredBanners();
    const target = banners.find(b => b.id === id);

    banners = banners.filter(b => b.id !== id);
    banners = normalizeSpotlightBannerOrder(banners);
    saveStoredBanners(banners);

    if (target && target.type === 'show' && target.showId) {
      try {
        await prisma.show.update({
          where: { id: parseInt(target.showId, 10) },
          data: { isFeatured: false }
        });
      } catch (e) { }
    }

    res.json({ message: 'Banner removed successfully', banners });
  } catch (error) {
    console.error('Error deleting banner:', error);
    res.status(500).json({ error: 'Failed to delete banner' });
  }
});

// POST /api/admin/banners/:id/spotlight - Designate as the reserved Spotlight Banner (Slide #1)
router.post(['/banners/:id/spotlight', '/shows/banners/:id/spotlight'], authenticate, requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    let banners = await getStoredBanners();
    const targetIdx = banners.findIndex(b => b.id === id);

    if (targetIdx === -1) {
      return res.status(404).json({ error: 'Banner not found' });
    }

    banners.forEach(b => { b.isSpotlight = false; });
    banners[targetIdx].isSpotlight = true;

    banners = normalizeSpotlightBannerOrder(banners);
    saveStoredBanners(banners);

    if (banners.length > 0) {
      discordNotifier.notifySpotlightBanner(banners[0]);
    }

    res.json({ message: 'Banner is now reserved as the Spotlight banner (Slide #1)', banners });
  } catch (error) {
    console.error('Error designating spotlight banner:', error);
    res.status(500).json({ error: 'Failed to update spotlight banner' });
  }
});

// POST /api/admin/banners/reorder - Reorder carousel slides
router.post('/banners/reorder', authenticate, requireAdmin, async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids)) {
      return res.status(400).json({ error: 'ids array required' });
    }

    let banners = await getStoredBanners();
    const map = new Map(banners.map(b => [b.id, b]));

    const reordered = [];
    ids.forEach(id => {
      if (map.has(id)) {
        reordered.push(map.get(id));
        map.delete(id);
      }
    });

    map.forEach(val => reordered.push(val));

    if (reordered.length > 0) {
      reordered.forEach((b, idx) => {
        b.isSpotlight = (idx === 0);
      });
    }

    saveStoredBanners(reordered);
    res.json({ message: 'Banners reordered successfully', banners: reordered });
  } catch (error) {
    console.error('Error reordering banners:', error);
    res.status(500).json({ error: 'Failed to reorder banners' });
  }
});

// POST /api/admin/shows/:id/feature - Fully customize banner overrides (Backwards compatibility)
router.post('/shows/:id/feature', authenticate, requireAdmin, imageUpload.fields([{ name: 'banner', maxCount: 1 }]), async (req, res) => {
  try {
    const showId = parseInt(req.params.id);
    const { titleOverride, descriptionOverride, isFeatured, isSpotlight } = req.body;

    const show = await prisma.show.findUnique({ where: { id: showId } });
    if (!show) {
      return res.status(404).json({ error: 'Show not found.' });
    }

    let bannerUrl = show.banner;
    if (req.files && req.files['banner']) {
      const bannerFile = req.files['banner'][0];
      const bannerKey = `banners/${Date.now()}-${sanitizeFileName(bannerFile.originalname, 'banner.jpg')}`;
      bannerUrl = await uploadToS3(bannerKey, bannerFile.buffer, bannerFile.mimetype);
    }

    const updatedShow = await prisma.show.update({
      where: { id: showId },
      data: {
        isFeatured: isFeatured === 'false' ? false : true,
        title: titleOverride || show.title,
        description: descriptionOverride || show.description,
        banner: bannerUrl
      }
    });

    // Synchronize with carousel_banners.json
    try {
      let banners = await getStoredBanners();
      const existingIdx = banners.findIndex(b => b.showId === showId || b.id === `show-${showId}`);
      if (isFeatured === 'false') {
        if (existingIdx >= 0) {
          banners.splice(existingIdx, 1);
        }
      } else {
        const bannerItem = {
          id: `show-${showId}`,
          type: 'show',
          showId: showId,
          anilistId: null,
          title: titleOverride || show.title,
          description: descriptionOverride || show.description || '',
          poster: show.poster || '',
          banner: bannerUrl || show.banner || show.poster || '',
          rating: show.rating ? String(show.rating) : '9.8',
          year: show.year ? String(show.year) : '2025',
          badge: show.badge || '4K UHD',
          isSpotlight: isSpotlight === true || isSpotlight === 'true',
          isLunar: false,
          updatedAt: new Date().toISOString()
        };
        if (existingIdx >= 0) {
          banners[existingIdx] = { ...banners[existingIdx], ...bannerItem };
        } else {
          bannerItem.createdAt = new Date().toISOString();
          if (bannerItem.isSpotlight) {
            banners.unshift(bannerItem);
          } else {
            banners.push(bannerItem);
          }
        }
      }
      banners = normalizeSpotlightBannerOrder(banners);
      saveStoredBanners(banners);
    } catch (syncErr) {
      console.error('Error syncing show to carousel_banners:', syncErr);
    }

    res.json({ message: 'Show featured settings updated successfully.', show: updatedShow });
  } catch (error) {
    console.error('Error updating featured settings:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /api/admin/users - List all registered users
router.get('/users', authenticate, requireAdmin, async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      orderBy: { createdAt: 'desc' }
    });
    res.json(users.map(({ passwordHash, ...u }) => u));
  } catch (error) {
    console.error('Error listing users:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /api/admin/users - Create new user / administrator
const bcrypt = require('bcryptjs');
router.post('/users', authenticate, requireAdmin, async (req, res) => {
  try {
    const { email, password, role, isBanned } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return res.status(400).json({ error: 'Email is already registered.' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash,
        role: role || 'USER',
        isBanned: isBanned === 'true' || isBanned === true
      }
    });
    discordNotifier.notifyAudit('Admin Created User', `Created user #${user.id} (${discordNotifier.maskEmail(user.email)}).`, {
      color: discordNotifier.COLORS.CYAN,
      fields: [
        { name: 'Role', value: user.role, inline: true },
        { name: 'Banned', value: String(user.isBanned), inline: true },
        { name: 'By Admin', value: `User #${req.user.id}`, inline: true },
      ],
    });
    res.status(201).json({ id: user.id, email: user.email, role: user.role, isBanned: user.isBanned });
  } catch (error) {
    console.error('Error creating user:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// PUT /api/admin/users/:id - Edit user role, Otaku rank promotion, email, password, or ban status
router.put('/users/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const userId = parseInt(req.params.id);
    const { email, password, role, vipRank, level, xp, username, isBanned } = req.body;
    const data = {};
    if (email) data.email = email;
    if (username !== undefined) data.username = username ? String(username).trim() : null;
    if (password) {
      data.passwordHash = await bcrypt.hash(password, 10);
    }
    if (role) data.role = role;
    if (vipRank) data.vipRank = vipRank;
    if (level !== undefined) data.level = Math.max(1, parseInt(level) || 1);
    if (xp !== undefined) data.xp = Math.max(0, parseInt(xp) || 0);
    if (isBanned !== undefined) {
      data.isBanned = isBanned === 'true' || isBanned === true;
    }
    const user = await prisma.user.update({
      where: { id: userId },
      data
    });
    discordNotifier.notifyAudit(
      user.isBanned ? 'Admin Updated User (Banned)' : 'Admin Updated User',
      `Updated user **${user.username || `#${user.id}`}** (${discordNotifier.maskEmail(user.email)}).`,
      {
        color: user.isBanned ? discordNotifier.COLORS.RED : discordNotifier.COLORS.AMBER,
        fields: [
          { name: 'Role', value: user.role, inline: true },
          { name: 'Rank', value: `${user.vipRank} (Lv ${user.level})`, inline: true },
          { name: 'By Admin', value: `User #${req.user.id}`, inline: true },
        ],
      }
    );
    res.json({
      id: user.id,
      email: user.email,
      username: user.username,
      role: user.role,
      vipRank: user.vipRank,
      level: user.level,
      xp: user.xp,
      isBanned: user.isBanned
    });
  } catch (error) {
    console.error('Error editing user:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// DELETE /api/admin/users/:id - Delete a user completely
router.delete('/users/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const userId = parseInt(req.params.id);
    if (userId === req.user.id) {
      return res.status(400).json({ error: 'You cannot delete your own admin account.' });
    }
    await prisma.user.delete({ where: { id: userId } });
    discordNotifier.notifyAudit('Admin Deleted User', `Deleted user #${userId}.`, {
      color: discordNotifier.COLORS.RED,
      fields: [{ name: 'By Admin', value: `User #${req.user.id}`, inline: true }],
    });
    res.json({ message: 'User deleted successfully.' });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// PUT /api/admin/episodes/:id - Fully update and edit single episode metadata/source
router.put('/episodes/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const episodeId = parseInt(req.params.id);
    const { title, episodeNumber, description, duration, videoUrl, s3Url, localUrl, transcodeStatus } = req.body;
    const data = {};
    if (title) data.title = title;
    if (episodeNumber) data.episodeNumber = parseInt(episodeNumber);
    if (description !== undefined) data.description = description;
    if (duration !== undefined) data.duration = duration;

    // Both server URLs: Server 1 (AWS S3) and Server 2 (Laptop Local Storage)
    if (s3Url !== undefined) data.s3Url = s3Url && s3Url.trim() ? s3Url.trim() : null;
    if (localUrl !== undefined) data.localUrl = localUrl && localUrl.trim() ? localUrl.trim() : null;

    if (videoUrl !== undefined && videoUrl.trim()) {
      data.videoUrl = videoUrl.trim();
    } else if (data.localUrl || data.s3Url) {
      data.videoUrl = data.localUrl || data.s3Url;
    } else if (s3Url !== undefined || localUrl !== undefined) {
      data.videoUrl = null;
    }

    if (transcodeStatus !== undefined) data.transcodeStatus = transcodeStatus;
    const episode = await prisma.episode.update({
      where: { id: episodeId },
      data
    });
    res.json({ message: 'Episode updated successfully.', episode });
  } catch (error) {
    console.error('Error editing episode:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// PUT /api/admin/shows/:id - Fully update and edit single show metadata, poster/banner, categories
router.put('/shows/:id', authenticate, requireAdmin, imageUpload.fields([{ name: 'poster', maxCount: 1 }, { name: 'banner', maxCount: 1 }]), async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ error: 'Invalid show ID.' });
    }

    const { title, description, rating, year, runtime, badge, dubsub, categoryIds, isFeatured, type } = req.body;

    if (!title || !description || !year || !runtime) {
      return res.status(400).json({ error: 'Required fields missing: title, description, year, runtime.' });
    }

    const currentShow = await prisma.show.findUnique({ where: { id } });
    if (!currentShow) {
      return res.status(404).json({ error: 'Show not found.' });
    }

    let posterUrl = currentShow.poster;
    if (req.files && req.files['poster']) {
      const posterFile = req.files['poster'][0];
      const posterKey = `posters/${Date.now()}-${sanitizeFileName(posterFile.originalname, 'poster.jpg')}`;
      console.log(`Uploading updated poster: ${posterKey}...`);
      posterUrl = await uploadToS3(posterKey, posterFile.buffer, posterFile.mimetype);
    }

    let bannerUrl = currentShow.banner;
    if (req.files && req.files['banner']) {
      const bannerFile = req.files['banner'][0];
      const bannerKey = `banners/${Date.now()}-${sanitizeFileName(bannerFile.originalname, 'banner.jpg')}`;
      console.log(`Uploading updated banner: ${bannerKey}...`);
      bannerUrl = await uploadToS3(bannerKey, bannerFile.buffer, bannerFile.mimetype);
    }

    // Parse category IDs
    let parsedCategoryIds = [];
    if (categoryIds) {
      if (Array.isArray(categoryIds)) {
        parsedCategoryIds = categoryIds.map(catId => parseInt(catId));
      } else if (typeof categoryIds === 'string') {
        try {
          const parsed = JSON.parse(categoryIds);
          if (Array.isArray(parsed)) {
            parsedCategoryIds = parsed.map(catId => parseInt(catId));
          } else {
            parsedCategoryIds = [parseInt(parsed)];
          }
        } catch (e) {
          parsedCategoryIds = categoryIds.split(',').map(catId => parseInt(catId.trim())).filter(catId => !isNaN(catId));
        }
      }
    }

    // Update show categories and details via db transactions or consecutive updates
    await prisma.categoryOnShow.deleteMany({
      where: { showId: id }
    });

    const updatedShow = await prisma.show.update({
      where: { id },
      data: {
        title,
        description,
        type: type || 'series',
        rating: parseFloat(rating) || 0.0,
        poster: posterUrl,
        banner: bannerUrl,
        year,
        runtime,
        badge: badge || 'HD',
        dubsub: dubsub === 'true' || dubsub === true,
        isFeatured: isFeatured === 'true' || isFeatured === true,
        categories: {
          create: parsedCategoryIds.map(catId => ({
            category: { connect: { id: catId } }
          }))
        }
      },
      include: {
        categories: {
          include: { category: true }
        }
      }
    });

    // If movie/show stream URLs provided
    if (req.body.s3Url !== undefined || req.body.localUrl !== undefined) {
      const cleanS3 = req.body.s3Url ? req.body.s3Url.trim() : null;
      const cleanLocal = req.body.localUrl ? req.body.localUrl.trim() : null;
      const effectiveVideoUrl = cleanLocal || cleanS3 || null;

      const firstEp = await prisma.episode.findFirst({
        where: { showId: id },
        orderBy: { episodeNumber: 'asc' }
      });
      if (firstEp) {
        await prisma.episode.update({
          where: { id: firstEp.id },
          data: {
            s3Url: cleanS3,
            localUrl: cleanLocal,
            videoUrl: effectiveVideoUrl || firstEp.videoUrl,
            transcodeStatus: effectiveVideoUrl ? 'COMPLETED' : firstEp.transcodeStatus
          }
        });
      } else if (effectiveVideoUrl) {
        await prisma.episode.create({
          data: {
            showId: id,
            title: title || 'Full Movie',
            episodeNumber: 1,
            description: description || '',
            duration: runtime || '',
            videoUrl: effectiveVideoUrl,
            s3Url: cleanS3,
            localUrl: cleanLocal,
            transcodeStatus: 'COMPLETED'
          }
        });
      }
    }

    res.json(updatedShow);
  } catch (error) {
    console.error('Error updating show:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /api/admin/discord/status - Check configured Discord webhook channels (never exposes secret URLs)
router.get('/discord/status', authenticate, requireAdmin, (req, res) => {
  res.json({ channels: discordNotifier.getChannelStatus() });
});

// POST /api/admin/discord/test - Send test messages to all configured Discord webhook channels
router.post('/discord/test', authenticate, requireAdmin, async (req, res) => {
  try {
    const results = await discordNotifier.sendChannelTestMessages();
    res.json({ success: true, results });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to send test webhook messages.' });
  }
});

// POST /api/admin/discord/announce-apk - Broadcast a new Android APK release to #releases
router.post('/discord/announce-apk', authenticate, requireAdmin, async (req, res) => {
  try {
    const { version, notes, downloadUrl } = req.body || {};
    const result = await discordNotifier.notifyApkRelease({ version, notes, downloadUrl });
    res.json({ success: Boolean(result && result.ok), result });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to announce APK release.' });
  }
});

module.exports = router;
