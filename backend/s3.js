const path = require('path');
const fs = require('fs');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

function normalizePlatformPath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  let trimmed = inputPath.trim();
  if (!trimmed) return '';

  // Translate WSL-style /mnt/<drive>/... paths when running natively on Windows
  if (process.platform === 'win32') {
    const wslMatch = trimmed.match(/^\/mnt\/([a-zA-Z])(?:\/(.*))?$/);
    if (wslMatch) {
      const drive = wslMatch[1].toUpperCase();
      const rest = (wslMatch[2] || '').replace(/\//g, '\\');
      return `${drive}:\\${rest}`;
    }
  }
  return trimmed;
}

function getDefaultUploadsDir() {
  const defaultDir = fs.existsSync('/app/uploads') ? '/app/uploads' : path.join(__dirname, '../uploads');
  if (!fs.existsSync(defaultDir)) {
    try { fs.mkdirSync(defaultDir, { recursive: true }); } catch (e) { }
  }
  return defaultDir;
}

function getSettingsFilePath() {
  return path.join(getDefaultUploadsDir(), 'settings.json');
}

function readSettingsFile() {
  const candidates = [getSettingsFilePath()];
  const envCustom = normalizePlatformPath(process.env.LOCAL_STORAGE_PATH);
  if (envCustom) {
    candidates.unshift(path.join(path.resolve(envCustom), 'settings.json'));
  }
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e) { }
    }
  }
  return {};
}

function getUploadsDir(customOverride) {
  const custom = normalizePlatformPath(customOverride || process.env.LOCAL_STORAGE_PATH);
  if (custom) {
    const resolved = path.resolve(custom);
    if (!fs.existsSync(resolved)) {
      try {
        fs.mkdirSync(resolved, { recursive: true });
      } catch (e) {
        console.warn('Could not create custom storage directory:', e.message);
      }
    }
    if (fs.existsSync(resolved)) {
      return resolved;
    }
    console.warn(`[Storage] Path "${resolved}" is not accessible. Falling back to default directory.`);
  }
  return getDefaultUploadsDir();
}

function getAllUploadRoots() {
  const roots = [];
  const addRoot = (dirPath) => {
    const normalized = normalizePlatformPath(dirPath);
    if (!normalized) return;
    const resolved = path.resolve(normalized);
    if (!roots.includes(resolved) && fs.existsSync(resolved)) {
      roots.push(resolved);
    }
  };

  addRoot(getUploadsDir());
  const settings = readSettingsFile();
  if (settings.localStoragePath) addRoot(settings.localStoragePath);
  if (Array.isArray(settings.extraStoragePaths)) {
    settings.extraStoragePaths.forEach(addRoot);
  }
  addRoot(getDefaultUploadsDir());
  return roots;
}

function registerExtraStoragePath(customPath) {
  const normalized = normalizePlatformPath(customPath);
  if (!normalized) return;
  const resolved = path.resolve(normalized);
  try {
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    }
  } catch (e) {
    console.warn('[Storage] Failed creating extra storage path:', e.message);
    return;
  }

  try {
    const settingsFile = getSettingsFilePath();
    let settings = { bannerSlideTime: 6000 };
    if (fs.existsSync(settingsFile)) {
      try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch (e) { }
    }
    if (!Array.isArray(settings.extraStoragePaths)) {
      settings.extraStoragePaths = [];
    }
    if (!settings.extraStoragePaths.includes(resolved)) {
      settings.extraStoragePaths.push(resolved);
      fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
    }
  } catch (e) {
    console.warn('[Storage] Failed persisting extraStoragePaths:', e.message);
  }
}

function moveFileSafe(srcPath, destPath) {
  const destDir = path.dirname(destPath);
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  if (fs.existsSync(destPath)) {
    fs.unlinkSync(destPath);
  }
  try {
    fs.renameSync(srcPath, destPath);
  } catch (err) {
    if (err.code === 'EXDEV' || err.code === 'EPERM') {
      fs.copyFileSync(srcPath, destPath);
      try { fs.unlinkSync(srcPath); } catch (e) { }
    } else {
      throw err;
    }
  }
}

function getS3Client() {
  return new S3Client({
    region: process.env.AWS_REGION || 'ap-south-1',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
    },
  });
}

const s3Client = getS3Client();

async function uploadToS3(key, buffer, mimeType, storageTypeOverride, storagePathOverride) {
  const storageType = (storageTypeOverride || process.env.STORAGE_TYPE || 'local').toLowerCase().trim();

  // If storage type is 'local' (default for laptop server), save directly to disk
  if (storageType !== 's3') {
    const uploadsDir = getUploadsDir(storagePathOverride);
    const cleanKey = key.replace(/^[/\\]+/, '');
    const targetPath = path.join(uploadsDir, cleanKey);
    const targetFolder = path.dirname(targetPath);

    if (!fs.existsSync(targetFolder)) {
      fs.mkdirSync(targetFolder, { recursive: true });
    }

    fs.writeFileSync(targetPath, buffer);
    console.log(`[Storage] Saved file locally to disk: ${targetPath}`);
    return `/uploads/${cleanKey.replace(/\\/g, '/')}`;
  }

  // AWS S3 upload mode
  const bucket = process.env.AWS_S3_BUCKET || 'serverbuket-12';
  const region = process.env.AWS_REGION || 'ap-south-1';
  const client = getS3Client();

  try {
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: buffer,
      ContentType: mimeType,
      ACL: 'public-read',
    });
    await client.send(command);
  } catch (err) {
    const msg = String(err.message || err.Code || '');
    if (err.name === 'AccessControlListNotSupported' || msg.includes('does not allow ACLs') || msg.includes('AccessControlListNotSupported')) {
      const commandNoAcl = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: mimeType,
      });
      await client.send(commandNoAcl);
    } else {
      throw err;
    }
  }

  return `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
}

/**
 * Prune stale raw upload files, abandoned chunk/transcode folders, and zero-byte orphan temp files.
 */
/**
 * Check available filesystem space for a directory (walks up to nearest existing parent).
 */
function checkDiskSpace(targetDir, requiredBytes = 0) {
  try {
    if (typeof fs.statfsSync !== 'function') {
      return { availableBytes: null, totalBytes: null, availableGB: null, totalGB: null, usedPct: null, sufficient: true };
    }
    let checkPath = path.resolve(targetDir || getDefaultUploadsDir());
    while (!fs.existsSync(checkPath)) {
      const parent = path.dirname(checkPath);
      if (parent === checkPath) break;
      checkPath = parent;
    }
    const stat = fs.statfsSync(checkPath);
    const blockSize = Number(stat.bsize || 4096);
    const availableBytes = Number(stat.bavail) * blockSize;
    const totalBytes = Number(stat.blocks) * blockSize;
    const usedPct = totalBytes > 0 ? Math.round(((totalBytes - availableBytes) / totalBytes) * 100) : 0;
    return {
      availableBytes,
      totalBytes,
      availableGB: parseFloat((availableBytes / (1024 ** 3)).toFixed(2)),
      totalGB: parseFloat((totalBytes / (1024 ** 3)).toFixed(2)),
      usedPct,
      sufficient: availableBytes >= requiredBytes,
    };
  } catch (_) {
    return { availableBytes: null, totalBytes: null, availableGB: null, totalGB: null, usedPct: null, sufficient: true };
  }
}

/**
 * Prune stale raw upload files, abandoned chunk/transcode folders, and zero-byte orphan temp files.
 */
function pruneUploadRoots({
  maxAgeMs = 2 * 24 * 60 * 60 * 1000,
  maxAgeMs = 24 * 60 * 60 * 1000,
  transcodeDirMaxAgeMs = 6 * 60 * 60 * 1000,
  untaggedRawMaxAgeMs = 6 * 60 * 60 * 1000,
  emptyFileMaxAgeMs = 5 * 60 * 1000,
} = {}) {
  const roots = getAllUploadRoots();
  if (roots.length === 0) {
    return { deletedCount: 0, freedBytes: 0, freedMB: 0 };
  }

  const now = Date.now();
  let deletedCount = 0;
  let freedBytes = 0;

  for (const rootDir of roots) {
    if (!fs.existsSync(rootDir)) continue;
    let files = [];
    try {
      files = fs.readdirSync(rootDir);
    } catch (_) {
      continue;
    }

    for (const file of files) {
      // Never delete persistent application assets
      if (file === 'videos' || file === 'posters' || file === 'banners' || file === 'settings.json') {
        continue;
      }

      const filePath = path.join(rootDir, file);
      try {
        const stats = fs.statSync(filePath);
        const ageMs = now - stats.mtimeMs;
        const isRawVideo = file.startsWith('raw-') || /\.(mkv|mp4|avi|mov|ts|m3u8)$/i.test(file);
        const isChunkDir = stats.isDirectory() && file.startsWith('chunks_');
        const isTranscodeDir = stats.isDirectory() && file.startsWith('transcode_');
        const isOrphanEmptyRaw = stats.isFile() && file.startsWith('raw-') && stats.size === 0 && ageMs > emptyFileMaxAgeMs;
        const isOrphanUntaggedRaw = stats.isFile() && file.startsWith('raw-') && !/ep_\d+/.test(file) && ageMs > untaggedRawMaxAgeMs;
        const isStaleTranscode = isTranscodeDir && ageMs > transcodeDirMaxAgeMs;

        if ((ageMs > maxAgeMs && (isRawVideo || isChunkDir || isTranscodeDir)) || isOrphanEmptyRaw) {
        if ((ageMs > maxAgeMs && (isRawVideo || isChunkDir)) || isStaleTranscode || isOrphanEmptyRaw || isOrphanUntaggedRaw) {
          if (stats.isDirectory()) {
            fs.rmSync(filePath, { recursive: true, force: true });
          } else {
            freedBytes += stats.size;
            fs.unlinkSync(filePath);
          }
          deletedCount++;
        }
      } catch (_) { }
    }
  }

  const freedMB = parseFloat((freedBytes / (1024 * 1024)).toFixed(1));
  return { deletedCount, freedBytes, freedMB };
}

module.exports = {
  s3Client,
  uploadToS3,
  getUploadsDir,
  getDefaultUploadsDir,
  getAllUploadRoots,
  registerExtraStoragePath,
  normalizePlatformPath,
  moveFileSafe,
  readSettingsFile,
  checkDiskSpace,
  pruneUploadRoots,
};
