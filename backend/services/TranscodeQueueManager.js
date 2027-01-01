const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { PrismaClient } = require('@prisma/client');
const { getUploadsDir, getAllUploadRoots, normalizePlatformPath } = require('../s3');
const redis = require('../redis');
const discordNotifier = require('./discordNotifier');
const prisma = new PrismaClient();

async function updateEpisodeWithRetry(episodeId, data, retries = 3) {
  const delays = [500, 1500, 3000];
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await prisma.episode.update({ where: { id: episodeId }, data });
    } catch (err) {
      if (attempt === retries) {
        console.error(`[QueueManager] Failed DB update for Ep ${episodeId} after ${retries + 1} attempts:`, err.message);
        throw err;
      }
      await new Promise(r => setTimeout(r, delays[attempt] || 2000));
    }
  }
}

function getPythonExecutable() {
  if (process.env.PYTHON_EXECUTABLE && process.env.PYTHON_EXECUTABLE.trim()) {
    return process.env.PYTHON_EXECUTABLE.trim();
  }

  // Check virtual environment candidates first
  const projectRoot = path.join(__dirname, '../..');
  const workerDir = path.join(__dirname, '../../worker');
  const isWin = process.platform === 'win32';
  const binSub = isWin ? 'Scripts' : 'bin';
  const pyExeName = isWin ? 'python.exe' : 'python3';
  const pyAltExeName = isWin ? 'python.exe' : 'python';

  const venvDirs = [
    path.join(projectRoot, 'venv'),
    path.join(projectRoot, '.venv'),
    path.join(workerDir, 'venv'),
    path.join(workerDir, '.venv'),
  ];

  for (const venv of venvDirs) {
    const mainPy = path.join(venv, binSub, pyExeName);
    if (fs.existsSync(mainPy)) return mainPy;
    const altPy = path.join(venv, binSub, pyAltExeName);
    if (fs.existsSync(altPy)) return altPy;
  }

  if (isWin) {
    return 'python';
  }
  try {
    const { execSync } = require('child_process');
    execSync('python3 --version', { stdio: 'ignore' });
    return 'python3';
  } catch (e) {
    return 'python';
  }
}

class TranscodeQueueManager {
  constructor() {
    this.queue = [];
    this.isProcessing = false;
    this.currentJob = null;
    this.activeChildProcess = null;
    this.currentJobTimeout = null;
    this.isPaused = false;
    this.redisWatcherInterval = null;
  }

  /**
   * Enqueue a new episode transcoding job.
   */
  async enqueueJob(job) {
    const episodeId = parseInt(job.episodeId, 10);
    const showId = parseInt(job.showId, 10);
    if (!episodeId || isNaN(episodeId)) {
      console.warn('[QueueManager] Cannot enqueue job with invalid episodeId:', job);
      return;
    }

    const formattedJob = { ...job, episodeId, showId };

    // Check if job is already running
    if (this.currentJob && this.currentJob.episodeId === episodeId) {
      console.log(`[QueueManager] Episode ${episodeId} is currently being transcoded.`);
      return;
    }

    // Check if job is already queued
    const alreadyInQueue = this.queue.some(j => j.episodeId === episodeId);
    if (alreadyInQueue) {
      console.log(`[QueueManager] Episode ${episodeId} is already queued in line.`);
      return;
    }

    if (this.isProcessing) {
      try {
        await prisma.episode.update({
          where: { id: episodeId },
          data: { transcodeStatus: 'PENDING' }
        });
      } catch (err) {
        console.warn(`[QueueManager] Could not update PENDING status for Episode ${episodeId}:`, err.message);
      }
    }

    this.isPaused = false;
    this.queue.push(formattedJob);
    console.log(`[QueueManager] 📥 Enqueued Episode ${episodeId} for Show ${showId}. Total in queue: ${this.queue.length}`);
    discordNotifier.notifyTranscodeUpdate({
      episodeId,
      showId,
      status: 'PENDING',
      storageType: formattedJob.storageType || process.env.STORAGE_TYPE || 'local',
      note: `Queued (#${this.queue.length} in line)`,
      source: 'queue',
    });

    this.processNext();
  }

  /**
   * Process the next job in the sequential queue.
   */
  async processNext() {
    if (this.isProcessing || this.isPaused || this.queue.length === 0) {
      return;
    }

    this.isProcessing = true;
    const job = this.queue.shift();
    this.currentJob = job;

    const { episodeId, showId, rawVideoPath, s3FolderKey, storageType, localStoragePath } = job;

    console.log(`\n====================================================`);
    console.log(`🚀 [QueueManager] STARTING Transcoding Job for Episode ${episodeId} (Show ${showId})`);
    console.log(`   Source File: ${rawVideoPath}`);
    console.log(`   Storage Destination: ${storageType || 'local'} (${localStoragePath || 'default'})`);
    console.log(`====================================================\n`);

    // Verify source video file exists on disk
    if (!rawVideoPath || !fs.existsSync(rawVideoPath)) {
      console.error(`❌ [QueueManager] Raw video file not found on disk for Episode ${episodeId}: ${rawVideoPath}`);
      try {
        await prisma.episode.update({
          where: { id: episodeId },
          data: {
            transcodeStatus: 'FAILED',
            stageDetails: JSON.stringify({
              uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
              transcoding: { percent: 0, speed: 'Source file missing', eta: 0, status: 'FAILED' },
              uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'FAILED' }
            })
          }
        });
      } catch (e) { }
      discordNotifier.notifyTranscodeUpdate({
        episodeId,
        showId,
        status: 'FAILED',
        storageType: storageType || process.env.STORAGE_TYPE || 'local',
        error: `Raw video file not found on disk: ${rawVideoPath}`,
        source: 'queue',
      });
      this.finishCurrentJob();
      return;
    }

    // Immediately mark as PROCESSING in DB
    const effectiveStorageType = (storageType || process.env.STORAGE_TYPE || 'local').toLowerCase().trim();
    const effectiveLocalPath = normalizePlatformPath(localStoragePath || process.env.LOCAL_STORAGE_PATH || '');
    try {
      await prisma.episode.update({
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
    } catch (err) {
      console.error(`[QueueManager] Failed to set PROCESSING status for Episode ${episodeId}:`, err.message);
    }
    discordNotifier.notifyTranscodeUpdate({
      episodeId,
      showId,
      status: 'PROCESSING',
      storageType: effectiveStorageType,
      note: 'Started transcoding pipeline',
      source: 'queue',
    });

    const pythonExecutable = getPythonExecutable();
    const scriptPath = path.join(__dirname, '../../worker/converter_helper.py');
    const binPath = path.join(__dirname, '../bin');

    const customEnv = { ...process.env };
    customEnv.BACKEND_URL = process.env.BACKEND_URL || `http://127.0.0.1:${process.env.PORT || 8000}`;
    customEnv.WORKER_WEBHOOK_SECRET = process.env.WORKER_WEBHOOK_SECRET || 'infinx_webhook_shared_secret_2026';
    customEnv.STORAGE_TYPE = effectiveStorageType;
    if (effectiveLocalPath) {
      customEnv.LOCAL_STORAGE_PATH = effectiveLocalPath;
    }

    // Platform-safe PATH delimiter (':' on Linux/WSL, ';' on Windows)
    const pathKey = Object.keys(customEnv).find(k => k.toLowerCase() === 'path') || 'PATH';
    const originalPath = customEnv[pathKey] || '';
    customEnv[pathKey] = `${binPath}${path.delimiter}${originalPath}`;

    const spawnArgs = [
      scriptPath,
      rawVideoPath,
      episodeId.toString(),
      showId.toString(),
      s3FolderKey,
      effectiveStorageType,
      effectiveLocalPath
    ];

    console.log(`[QueueManager] Spawning: ${pythonExecutable} ${scriptPath}`);

    try {
      const child = spawn(pythonExecutable, spawnArgs, {
        env: customEnv,
        shell: false
      });
      this.activeChildProcess = child;

      // Safety timeout: By default, wall-clock timeout is disabled (0 / null)
      // so long movie or series transcodes (6-7+ hours) can run to completion.
      // An optional ceiling can be configured via TRANSCODE_TIMEOUT_HOURS in .env.
      const timeoutHours = parseFloat(process.env.TRANSCODE_TIMEOUT_HOURS || '0');
      if (timeoutHours > 0) {
        const timeoutMs = timeoutHours * 60 * 60 * 1000;
        console.log(`⏱️ [QueueManager] Maximum job watchdog configured for ${timeoutHours} hours.`);
        this.currentJobTimeout = setTimeout(async () => {
          console.error(`⏱️ [QueueManager] Configured transcode timeout (${timeoutHours}h) reached for Episode ${episodeId}. Terminating process...`);
          this.killActiveChild();
          try {
            await prisma.episode.update({
              where: { id: episodeId },
              data: {
                transcodeStatus: 'FAILED',
                stageDetails: JSON.stringify({
                  storageType: effectiveStorageType,
                  uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
                  transcoding: { percent: 0, speed: `Exceeded ${timeoutHours}h timeout`, eta: 0, status: 'FAILED', error: `Transcode exceeded configured timeout of ${timeoutHours} hours` },
                  uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'FAILED' }
                })
              }
            });
          } catch (e) { }
          discordNotifier.notifyTranscodeUpdate({
            episodeId,
            showId,
            status: 'FAILED',
            storageType: effectiveStorageType,
            error: `Transcode exceeded configured timeout of ${timeoutHours} hours`,
            source: 'watchdog',
          });
          this.finishCurrentJob();
        }, timeoutMs);
      } else {
        console.log(`⏱️ [QueueManager] No wall-clock timeout limit applied (unlimited runtime allowed).`);
        this.currentJobTimeout = null;
      }

      // Inactivity Watchdog: Only intervenes if process emits zero output for 30 consecutive minutes
      let inactivityTimer = null;
      const INACTIVITY_LIMIT_MS = 30 * 60 * 1000; // 30 minutes of absolute silence
      const resetInactivity = () => {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        inactivityTimer = setTimeout(async () => {
          console.error(`⚠️ [QueueManager] Inactivity watchdog: Transcoder for Episode ${episodeId} produced no output for 30 minutes. Terminating frozen process...`);
          this.killActiveChild();
          try {
            await prisma.episode.update({
              where: { id: episodeId },
              data: {
                transcodeStatus: 'FAILED',
                stageDetails: JSON.stringify({
                  storageType: effectiveStorageType,
                  uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
                  transcoding: { percent: 0, speed: 'Hung (30m silence)', eta: 0, status: 'FAILED', error: 'Transcoder produced no output for 30 minutes' },
                  uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'FAILED' }
                })
              }
            });
          } catch (e) { }
          discordNotifier.notifyTranscodeUpdate({
            episodeId,
            showId,
            status: 'FAILED',
            storageType: effectiveStorageType,
            error: 'Transcoder produced no output for 30 minutes (hung process terminated)',
            source: 'watchdog',
          });
          this.finishCurrentJob();
        }, INACTIVITY_LIMIT_MS);
      };
      resetInactivity();

      let stdoutData = '';
      let stderrData = '';
      let isJobFinished = false;
      let lastProgressUpdateTime = 0;

      child.stdout.on('data', (data) => {
        resetInactivity();
        const text = data.toString();
        stdoutData += text;
        const lines = text.trim().split('\n');
        lines.forEach(line => {
          console.log(`[Transcoder Ep ${episodeId}] ${line}`);
          if (isJobFinished) return;

          // If line signals completion, ignore any in-flight progress overwrite
          if (line.includes('SUCCESS_PLAYBACK_URL:') || line.includes('COMPLETED 100.0%')) {
            return;
          }

          // Direct fallback parsing for live progress updates (throttled to 1 sec)
          const transcodeMatch = line.match(/TRANSCODING\s+([\d.]+)%(?:\s*\((.*)\))?/i);
          const uploadMatch = line.match(/UPLOADING_S3\s+([\d.]+)%(?:\s*\((.*)\))?/i);

          const now = Date.now();
          if (transcodeMatch && (now - lastProgressUpdateTime > 2500)) {
            lastProgressUpdateTime = now;
            const pct = parseFloat(transcodeMatch[1]);
            let spd = transcodeMatch[2] ? transcodeMatch[2].trim() : 'Processing';
            if (spd.endsWith(')')) spd = spd.slice(0, -1);
            const progStage = JSON.stringify({
              storageType: effectiveStorageType,
              uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
              transcoding: { percent: pct, speed: spd, eta: 0, status: 'PROCESSING' },
              uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'PENDING' }
            });
            prisma.episode.update({
              where: { id: episodeId },
              data: {
                transcodeStatus: 'PROCESSING',
                stageDetails: progStage
              }
            }).catch(() => { });
            discordNotifier.notifyTranscodeUpdate({
              episodeId,
              showId,
              status: 'PROCESSING',
              storageType: effectiveStorageType,
              stageDetails: progStage,
              source: 'queue',
            });
          } else if (uploadMatch && (now - lastProgressUpdateTime > 2500)) {
            lastProgressUpdateTime = now;
            const pct = parseFloat(uploadMatch[1]);
            let spd = uploadMatch[2] ? uploadMatch[2].trim() : 'Uploading';
            if (spd.endsWith(')')) spd = spd.slice(0, -1);
            const upStage = JSON.stringify({
              storageType: effectiveStorageType,
              uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
              transcoding: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
              uploadS3: { percent: pct, speed: spd, eta: 0, status: 'PROCESSING' }
            });
            prisma.episode.update({
              where: { id: episodeId },
              data: {
                transcodeStatus: 'PROCESSING',
                stageDetails: upStage
              }
            }).catch(() => { });
            discordNotifier.notifyTranscodeUpdate({
              episodeId,
              showId,
              status: 'PROCESSING',
              storageType: effectiveStorageType,
              stageDetails: upStage,
              source: 'queue',
            });
          }
        });
      });

      child.stderr.on('data', (data) => {
        resetInactivity();
        stderrData += data.toString();
        const lines = data.toString().trim().split('\n');
        lines.forEach(line => console.warn(`[Transcoder Ep ${episodeId}] ${line}`));
      });

      child.on('error', async (err) => {
        if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
        console.error(`❌ [QueueManager] Error executing transcoder for Episode ${episodeId}:`, err);
        try {
          await prisma.episode.update({
            where: { id: episodeId },
            data: { transcodeStatus: 'FAILED' }
          });
        } catch (e) { }
        discordNotifier.notifyTranscodeUpdate({
          episodeId,
          showId,
          status: 'FAILED',
          storageType: effectiveStorageType,
          error: err.message || String(err),
          source: 'queue',
        });
        this.finishCurrentJob();
      });

      child.on('close', async (code, signal) => {
        isJobFinished = true;
        if (inactivityTimer) {
          clearTimeout(inactivityTimer);
          inactivityTimer = null;
        }
        if (this.currentJobTimeout) {
          clearTimeout(this.currentJobTimeout);
          this.currentJobTimeout = null;
        }
        this.activeChildProcess = null;

        if (signal === 'SIGKILL' || signal === 'SIGTERM') {
          console.log(`⏹️ [QueueManager] Transcoder for Episode ${episodeId} was STOPPED/CANCELLED.`);
          try {
            const ep = await prisma.episode.findUnique({ where: { id: episodeId } });
            if (ep && (ep.transcodeStatus === 'PROCESSING' || ep.transcodeStatus === 'PENDING')) {
              await updateEpisodeWithRetry(episodeId, {
                transcodeStatus: 'FAILED',
                stageDetails: JSON.stringify({
                  uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
                  transcoding: { percent: 0, speed: 'Terminated or cancelled', eta: 0, status: 'FAILED', error: 'Transcode process stopped or killed' },
                  uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'FAILED' }
                })
              });
            }
          } catch (e) { }
          discordNotifier.notifyTranscodeUpdate({
            episodeId,
            showId,
            status: 'CANCELLED',
            storageType: effectiveStorageType,
            note: `Process stopped (${signal})`,
            source: 'queue',
          });
          this.finishCurrentJob();
          return;
        }

        console.log(`[QueueManager] Transcoder for Episode ${episodeId} exited with code ${code}`);

        if (code === 0) {
          const match = stdoutData.match(/SUCCESS_PLAYBACK_URL:\s*(\S+)/);
          let playbackUrl = match && match[1] ? match[1].trim() : null;
          if (!playbackUrl) {
            const ep = await prisma.episode.findUnique({ where: { id: episodeId } });
            if (ep && ep.videoUrl && ep.videoUrl.includes('master.m3u8')) playbackUrl = ep.videoUrl;
          }

          // Fallback reconstruction if stdout was missed or formatted differently
          if (!playbackUrl) {
            const cleanFolderKey = (s3FolderKey || `videos/show_${showId}/ep_${episodeId}`).replace(/^\/+|\/+$/g, '');
            if (job.storageType === 's3' || process.env.STORAGE_TYPE === 's3') {
              const bucket = process.env.AWS_S3_BUCKET || 'serverbuket-12';
              const region = process.env.AWS_REGION || 'ap-south-1';
              playbackUrl = `https://${bucket}.s3.${region}.amazonaws.com/${cleanFolderKey}/master.m3u8`;
            } else {
              playbackUrl = `/uploads/${cleanFolderKey}/master.m3u8`;
            }
          }

          console.log(`✅ [QueueManager] Episode ${episodeId} Transcoding COMPLETED! Playback URL: ${playbackUrl}`);
          try {
            const completeData = {
              transcodeStatus: 'COMPLETED',
              videoUrl: playbackUrl,
              stageDetails: JSON.stringify({
                storageType: effectiveStorageType,
                uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
                transcoding: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
                uploadS3: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' }
              })
            };
            if (job.storageType === 's3' || playbackUrl.includes('amazonaws.com')) {
              completeData.s3Url = playbackUrl;
            } else if (prisma.episode.fields && prisma.episode.fields.localUrl) {
              completeData.localUrl = playbackUrl;
            }

            try {
              await updateEpisodeWithRetry(episodeId, completeData);
            } catch (err) {
              if (completeData.localUrl && err.message && err.message.includes('localUrl')) {
                console.warn(`[QueueManager] Retrying completion update without localUrl for Ep ${episodeId}...`);
                delete completeData.localUrl;
                await updateEpisodeWithRetry(episodeId, completeData);
              } else {
                throw err;
              }
            }
          } catch (e) {
            console.error(`Error updating completed status for Ep ${episodeId}:`, e.message);
          }
          prisma.episode.findUnique({ where: { id: episodeId }, include: { show: true } })
            .then(epRec => {
              const showObj = epRec?.show || null;
              discordNotifier.notifyTranscodeUpdate({
                episodeId,
                showId,
                showTitle: showObj?.title,
                episodeNumber: epRec?.episodeNumber,
                status: 'COMPLETED',
                storageType: effectiveStorageType,
                videoUrl: playbackUrl,
                source: 'queue',
              });
              if (epRec) discordNotifier.notifyEpisodeReleased(epRec, showObj);
            })
            .catch(() => { });
          this.finishCurrentJob();
          return;
        }

        console.error(`❌ [QueueManager] Episode ${episodeId} Transcoding FAILED with code ${code}. Stderr: ${stderrData}`);
        const errLines = stderrData.trim().split('\n').filter(Boolean);
        const lastErr = errLines.slice(-3).join(' ') || `Transcode exited with code ${code}`;
        try {
          const ep = await prisma.episode.findUnique({ where: { id: episodeId } });
          let stageObj = {
            storageType: effectiveStorageType,
            uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
            transcoding: { percent: 0, speed: lastErr.substring(0, 80), eta: 0, status: 'FAILED', error: lastErr },
            uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'PENDING' }
          };
          if (ep && ep.stageDetails) {
            try {
              const prev = JSON.parse(ep.stageDetails);
              if (prev.transcoding && prev.transcoding.status === 'COMPLETED') {
                stageObj = {
                  ...prev,
                  storageType: prev.storageType || effectiveStorageType,
                  uploadS3: { ...(prev.uploadS3 || {}), status: 'FAILED', speed: lastErr.substring(0, 80), error: lastErr }
                };
              } else {
                stageObj = {
                  ...prev,
                  storageType: prev.storageType || effectiveStorageType,
                  transcoding: { ...(prev.transcoding || {}), status: 'FAILED', speed: lastErr.substring(0, 80), error: lastErr }
                };
              }
            } catch (e) { }
          }
          await updateEpisodeWithRetry(episodeId, {
            transcodeStatus: 'FAILED',
            stageDetails: JSON.stringify(stageObj)
          });
        } catch (e) { }
        discordNotifier.notifyTranscodeUpdate({
          episodeId,
          showId,
          status: 'FAILED',
          storageType: effectiveStorageType,
          stageDetails: JSON.stringify(stageObj),
          error: (stderrData || lastErr).slice(-15000),
          source: 'queue',
        });

        this.finishCurrentJob();
      });
    } catch (spawnErr) {
      console.error(`❌ [QueueManager] Critical spawn error for Episode ${episodeId}:`, spawnErr);
      try {
        await updateEpisodeWithRetry(episodeId, {
          transcodeStatus: 'FAILED',
          stageDetails: JSON.stringify({
            uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
            transcoding: { percent: 0, speed: spawnErr.message.substring(0, 80), eta: 0, status: 'FAILED', error: spawnErr.message },
            uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'PENDING' }
          })
        });
      } catch (e) { }
      discordNotifier.notifyTranscodeUpdate({
        episodeId,
        showId,
        status: 'FAILED',
        storageType: effectiveStorageType,
        error: spawnErr.message || String(spawnErr),
        source: 'queue',
      });
      this.finishCurrentJob();
    }
  }

  /**
   * Pause currently running active transcoding job or queue.
   */
  async pauseJob(episodeIdStr) {
    const episodeId = parseInt(episodeIdStr, 10);

    if (this.currentJob && this.currentJob.episodeId === episodeId) {
      if (this.activeChildProcess && process.platform !== 'win32') {
        this.activeChildProcess.kill('SIGSTOP');
      }
      this.isPaused = true;
      try {
        await prisma.episode.update({
          where: { id: episodeId },
          data: { transcodeStatus: 'PAUSED' }
        });
      } catch (e) { }
      console.log(`⏸️ [QueueManager] Paused active transcoding for Episode ${episodeId}`);
      discordNotifier.notifyTranscodeUpdate({ episodeId, status: 'PAUSED', note: 'Paused by admin', source: 'admin' });
      return { success: true, message: `Episode ${episodeId} transcoding paused.` };
    }

    const queuedIdx = this.queue.findIndex(j => j.episodeId === episodeId);
    if (queuedIdx !== -1) {
      try {
        await prisma.episode.update({
          where: { id: episodeId },
          data: { transcodeStatus: 'PAUSED' }
        });
      } catch (e) { }
      return { success: true, message: `Queued Episode ${episodeId} marked as paused.` };
    }

    return { success: false, message: `Episode ${episodeId} is not active or queued.` };
  }

  /**
   * Resume paused transcoding job or queue.
   */
  async resumeJob(episodeIdStr) {
    const episodeId = parseInt(episodeIdStr, 10);

    if (this.currentJob && this.currentJob.episodeId === episodeId && this.isPaused) {
      if (this.activeChildProcess && process.platform !== 'win32') {
        this.activeChildProcess.kill('SIGCONT');
      }
      this.isPaused = false;
      try {
        await prisma.episode.update({
          where: { id: episodeId },
          data: { transcodeStatus: 'PROCESSING' }
        });
      } catch (e) { }
      console.log(`▶️ [QueueManager] Resumed active transcoding for Episode ${episodeId}`);
      discordNotifier.notifyTranscodeUpdate({ episodeId, status: 'PROCESSING', note: 'Resumed by admin', source: 'admin' });
      return { success: true, message: `Episode ${episodeId} transcoding resumed.` };
    }

    this.isPaused = false;
    try {
      await prisma.episode.update({
        where: { id: episodeId },
        data: { transcodeStatus: 'PENDING' }
      });
    } catch (e) { }
    this.processNext();
    return { success: true, message: `Episode ${episodeId} queue resumed.` };
  }

  killActiveChild() {
    if (!this.activeChildProcess) return;
    const pid = this.activeChildProcess.pid;
    try {
      if (process.platform === 'win32' && pid) {
        execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
      } else {
        this.activeChildProcess.kill('SIGKILL');
      }
    } catch (e) {
      try { this.activeChildProcess.kill(); } catch (_) { }
    }
  }

  /**
   * Stop / Cancel running or queued transcoding job.
   */
  async stopJob(episodeIdStr) {
    const episodeId = parseInt(episodeIdStr, 10);

    if (this.currentJob && this.currentJob.episodeId === episodeId) {
      console.log(`⏹️ [QueueManager] Stopping active transcoding process for Episode ${episodeId}...`);
      if (this.currentJobTimeout) {
        clearTimeout(this.currentJobTimeout);
        this.currentJobTimeout = null;
      }
      this.killActiveChild();
      try {
        await prisma.episode.update({
          where: { id: episodeId },
          data: { transcodeStatus: 'CANCELLED' }
        });
      } catch (e) { }
      discordNotifier.notifyTranscodeUpdate({ episodeId, status: 'CANCELLED', note: 'Stopped by admin', source: 'admin' });
      return { success: true, message: `Stopped transcoding process for Episode ${episodeId}.` };
    }

    const queuedIdx = this.queue.findIndex(j => j.episodeId === episodeId);
    if (queuedIdx !== -1) {
      this.queue.splice(queuedIdx, 1);
      try {
        await prisma.episode.update({
          where: { id: episodeId },
          data: { transcodeStatus: 'CANCELLED' }
        });
      } catch (e) { }
      console.log(`⏹️ [QueueManager] Removed Episode ${episodeId} from pending queue.`);
      discordNotifier.notifyTranscodeUpdate({ episodeId, status: 'CANCELLED', note: 'Removed from queue by admin', source: 'admin' });
      return { success: true, message: `Episode ${episodeId} removed from transcoding queue.` };
    }

    return { success: false, message: `Episode ${episodeId} is not running or queued.` };
  }

  /**
   * Delete transcoding task & episode record from database.
   */
  async deleteJob(episodeIdStr) {
    const episodeId = parseInt(episodeIdStr, 10);

    // 1. Stop job if active or queued
    await this.stopJob(episodeId);

    // 2. Delete episode record from DB
    try {
      await prisma.episode.delete({
        where: { id: episodeId }
      });
      console.log(`🗑️ [QueueManager] Deleted Episode ${episodeId} from database.`);
      discordNotifier.notifyAudit('Transcode Task & Episode Deleted', `Deleted Episode #${episodeId} from DB and queue.`, {
        color: discordNotifier.COLORS.RED,
      });
      return { success: true, message: `Episode ${episodeId} and its transcoding job deleted.` };
    } catch (err) {
      console.error(`Error deleting episode ${episodeId}:`, err.message);
      return { success: false, message: `Could not delete episode: ${err.message}` };
    }
  }

  finishCurrentJob() {
    if (this.currentJobTimeout) {
      clearTimeout(this.currentJobTimeout);
      this.currentJobTimeout = null;
    }
    this.isProcessing = false;
    this.currentJob = null;
    this.activeChildProcess = null;
    this.isPaused = false;

    if (this.queue.length > 0) {
      console.log(`\n[QueueManager] 🔄 Moving to next queued job in line (${this.queue.length} remaining)...`);
      setTimeout(() => this.processNext(), 1000);
    } else {
      console.log(`\n[QueueManager] ✨ All queued transcoding jobs completed! Queue is now idle.`);
    }
  }

  /**
   * Scan database on server start for any PENDING or interrupted PROCESSING tasks,
   * restoring them or marking orphaned ones cleanly.
   */
  async syncPendingFromDB() {
    try {
      const pendingEpisodes = await prisma.episode.findMany({
        where: {
          transcodeStatus: { in: ['PENDING', 'PROCESSING', 'PAUSED'] }
        },
        orderBy: { createdAt: 'asc' }
      });

      if (pendingEpisodes.length === 0) return;

      console.log(`[QueueManager] Found ${pendingEpisodes.length} unfinished episodes in database. Checking source files...`);
      const uploadRoots = getAllUploadRoots();

      for (const ep of pendingEpisodes) {
        // 1. If videoUrl already exists and is working, mark COMPLETED immediately
        if (ep.videoUrl && ep.videoUrl.trim().length > 0) {
          console.log(`[QueueManager] Episode ${ep.id} already has videoUrl (${ep.videoUrl}). Auto-marking COMPLETED.`);
          await prisma.episode.update({
            where: { id: ep.id },
            data: { transcodeStatus: 'COMPLETED' }
          });
          continue;
        }

        // 2. Locate raw source video file specifically for this episode across upload roots
        let rawVideoPath = null;
        for (const uploadsDir of uploadRoots) {
          if (fs.existsSync(uploadsDir)) {
            const files = fs.readdirSync(uploadsDir);
            const matchFile = files.find(f =>
              f.startsWith('raw-') && (
                f.includes(`ep_${ep.id}-`) ||
                f.includes(`ep_${ep.id}_`) ||
                f.includes(`_${ep.id}_`) ||
                f.includes(`_${ep.id}.`) ||
                f.includes(`ep${ep.id}`)
              )
            );
            if (matchFile) {
              rawVideoPath = path.join(uploadsDir, matchFile);
              break;
            }
          }

          const legacyPath = path.join(uploadsDir, 'temp_raw', `raw_show_${ep.showId}_ep_${ep.id}.mp4`);
          if (fs.existsSync(legacyPath)) {
            rawVideoPath = legacyPath;
            break;
          }
        }

        if (rawVideoPath && fs.existsSync(rawVideoPath)) {
          const s3FolderKey = `videos/show_${ep.showId}/ep_${ep.id}`;
          let prevStorageType = process.env.STORAGE_TYPE || 'local';
          try {
            const sd = ep.stageDetails ? JSON.parse(ep.stageDetails) : null;
            if (sd && sd.storageType) prevStorageType = sd.storageType;
          } catch (e) { }
          console.log(`[QueueManager] Found source video for Episode ${ep.id}. Re-queueing for transcoding: ${rawVideoPath}`);
          this.enqueueJob({
            episodeId: ep.id,
            showId: ep.showId,
            rawVideoPath: rawVideoPath,
            s3FolderKey: s3FolderKey,
            storageType: prevStorageType,
            localStoragePath: process.env.LOCAL_STORAGE_PATH || ''
          });
        } else {
          console.log(`[QueueManager] No raw video file found on disk for Episode ${ep.id}. Marking FAILED so it does not stay stuck in PENDING.`);
          await prisma.episode.update({
            where: { id: ep.id },
            data: {
              transcodeStatus: 'FAILED',
              stageDetails: JSON.stringify({
                uploadServer: { percent: 100, speed: 'Done', eta: 0, status: 'COMPLETED' },
                transcoding: { percent: 0, speed: 'Source file missing', eta: 0, status: 'FAILED' },
                uploadS3: { percent: 0, speed: '0 MB/s', eta: 0, status: 'FAILED' }
              })
            }
          });
        }
      }
    } catch (err) {
      console.warn(`[QueueManager] Could not sync pending episodes from DB:`, err.message);
    }
  }

  /**
   * Watch Redis for any tasks pushed to 'transcode_tasks' that haven't been picked up,
   * automatically draining and executing them.
   */
  startRedisWatcher() {
    if (this.redisWatcherInterval) return;
    if (String(process.env.USE_EXTERNAL_WORKER || '').toLowerCase() === 'true') {
      console.log('[QueueManager] USE_EXTERNAL_WORKER=true; leaving Redis queue for external worker.');
      return;
    }

    this.redisWatcherInterval = setInterval(async () => {
      if (redis.status !== 'ready') return;
      try {
        const queueLen = await redis.llen('transcode_tasks');
        if (queueLen > 0) {
          console.log(`[QueueManager] 📥 Found ${queueLen} task(s) in Redis queue 'transcode_tasks'. Draining to native transcoder...`);
          const taskData = await redis.rpop('transcode_tasks');
          if (taskData) {
            const task = JSON.parse(taskData);
            if (task && task.episodeId) {
              const ep = await prisma.episode.findUnique({ where: { id: parseInt(task.episodeId, 10) } });
              if (ep && ep.transcodeStatus === 'COMPLETED') {
                return;
              }
              this.enqueueJob({
                episodeId: task.episodeId,
                showId: task.showId,
                rawVideoPath: task.sourceVideoPath,
                s3FolderKey: task.s3FolderKey,
                storageType: task.storageType,
                localStoragePath: task.localStoragePath
              });
            }
          }
        }
      } catch (err) {
        // Ignore redis poll errors
      }
    }, 4000);
  }

  getQueueStatus() {
    return {
      isProcessing: this.isProcessing,
      isPaused: this.isPaused,
      currentJob: this.currentJob,
      queueLength: this.queue.length,
      queue: this.queue.map(j => ({ episodeId: j.episodeId, showId: j.showId }))
    };
  }
}

const transcodeQueueManager = new TranscodeQueueManager();
module.exports = transcodeQueueManager;
