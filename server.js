const express = require('express');
const multer = require('multer');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const app = express();
const PORT = process.env.PORT || 3000;

const PUBLIC_DIR = path.join(__dirname, 'public');
const STORAGE_ROOT = process.env.STORAGE_DIR ? path.resolve(process.env.STORAGE_DIR) : null;
const UPLOADS_DIR = STORAGE_ROOT ? path.join(STORAGE_ROOT, 'uploads') : path.join(PUBLIC_DIR, 'uploads');
const THUMBS_DIR = STORAGE_ROOT ? path.join(STORAGE_ROOT, 'thumbs') : path.join(PUBLIC_DIR, 'thumbs');
const DATA_DIR = STORAGE_ROOT ? path.join(STORAGE_ROOT, 'data') : path.join(__dirname, 'data');
const META_FILE = path.join(DATA_DIR, 'museum-meta.json');

for (const dir of [PUBLIC_DIR, UPLOADS_DIR, THUMBS_DIR, DATA_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const DEFAULT_FOLDERS = [
  { id: 'f-eating', name: 'Bơ ăn dưa chuột', icon: '🥒' },
  { id: 'f-play', name: 'Bơ chạy & nghịch', icon: '🎡' },
  { id: 'f-sleep', name: 'Bơ ngủ say', icon: '😴' },
  { id: 'f-cute', name: 'Khoảnh khắc đáng yêu', icon: '💖' }
];

const IMAGE_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.avif', '.heic', '.heif'
]);
const VIDEO_EXTS = new Set([
  '.mp4', '.mov', '.webm', '.m4v', '.avi', '.mkv', '.3gp', '.ogv'
]);

const MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/mp4',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.3gp': 'video/3gpp',
  '.ogv': 'video/ogg'
};

// Serialize metadata writes to avoid race conditions on concurrent requests
let metaLock = Promise.resolve();
function withMetaLock(fn) {
  const run = metaLock.then(() => fn());
  metaLock = run.catch(() => {});
  return run;
}

async function readMeta() {
  try {
    const raw = await fsp.readFile(META_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      folders: Array.isArray(parsed.folders) && parsed.folders.length > 0
        ? parsed.folders
        : [...DEFAULT_FOLDERS],
      files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {}
    };
  } catch {
    const initial = { folders: [...DEFAULT_FOLDERS], files: {} };
    await writeMeta(initial);
    return initial;
  }
}

async function writeMeta(meta) {
  const tmpFile = `${META_FILE}.tmp`;
  await fsp.writeFile(tmpFile, JSON.stringify(meta, null, 2), 'utf8');
  await fsp.rename(tmpFile, META_FILE);
}

// SSE clients for real-time updates (e.g. phone QR upload -> PC browser)
const sseClients = new Set();
function broadcastEvent(eventName, payload = {}) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

function encodeFileId(relPath) {
  return Buffer.from(relPath, 'utf8').toString('base64url');
}

function decodeOriginalName(rawName) {
  try {
    return Buffer.from(rawName || 'file', 'latin1').toString('utf8');
  } catch {
    return rawName || 'file';
  }
}

function sanitizeFilename(originalName) {
  const base = path.basename(originalName || 'be-bo-file').trim();
  const ext = path.extname(base).toLowerCase();
  const stem = path.basename(base, path.extname(base))
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '') || 'be_bo_memory';
  return `${stem.slice(0, 80)}${ext}`;
}

function getMediaTypeByExt(ext) {
  const lower = ext.toLowerCase();
  if (IMAGE_EXTS.has(lower)) return 'image';
  if (VIDEO_EXTS.has(lower)) return 'video';
  return null;
}

async function scanUploadsRecursive(dir, relPrefix = '') {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      const nested = await scanUploadsRecursive(fullPath, relPath);
      results.push(...nested);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      const mediaType = getMediaTypeByExt(ext);
      if (!mediaType) continue;
      const stat = await fsp.stat(fullPath);
      results.push({ relPath, fullPath, ext, mediaType, stat });
    }
  }
  return results;
}

async function buildFilesPayload() {
  const meta = await readMeta();
  const scanned = await scanUploadsRecursive(UPLOADS_DIR);
  const defaultFolderId = meta.folders[0] ? meta.folders[0].id : 'f-eating';

  let totalBytes = 0;
  const files = scanned.map(({ relPath, ext, mediaType, stat }) => {
    totalBytes += stat.size;
    const saved = meta.files[relPath] || {};
    const id = encodeFileId(relPath);
    const fileName = saved.originalName || path.basename(relPath);
    const title = saved.title || path.basename(fileName, path.extname(fileName));
    const folderId = meta.folders.some((f) => f.id === saved.folderId)
      ? saved.folderId
      : defaultFolderId;

    let thumbUrl = null;
    if (saved.thumbName) {
      const thumbPath = path.join(THUMBS_DIR, saved.thumbName);
      if (fs.existsSync(thumbPath)) {
        thumbUrl = `/thumbs/${encodeURIComponent(saved.thumbName)}`;
      }
    }

    const encodedRelUrl = relPath.split('/').map(encodeURIComponent).join('/');
    return {
      id,
      storedName: relPath,
      fileName,
      title,
      type: mediaType,
      mimeType: MIME_MAP[ext] || (mediaType === 'video' ? 'video/mp4' : 'image/jpeg'),
      size: stat.size,
      url: `/uploads/${encodedRelUrl}`,
      thumbUrl,
      folderId,
      createdAt: saved.createdAt || Math.round(stat.birthtimeMs || stat.mtimeMs || Date.now())
    };
  });

  files.sort((a, b) => b.createdAt - a.createdAt);
  return {
    files,
    folders: meta.folders,
    totalCount: files.length,
    totalBytes
  };
}

function getLanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const ifaceList of Object.values(nets)) {
    if (!ifaceList) continue;
    for (const net of ifaceList) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

// Configure Multer to store uploaded images & videos directly in public/uploads/
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const originalUtf8 = decodeOriginalName(file.originalname);
    const safeName = sanitizeFilename(originalUtf8);
    let candidate = safeName;
    if (fs.existsSync(path.join(UPLOADS_DIR, candidate))) {
      const ext = path.extname(safeName);
      const stem = path.basename(safeName, ext);
      candidate = `${stem}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
    }
    cb(null, candidate);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 500 * 1024 * 1024, // 500 MB per file
    files: 50
  },
  fileFilter: (_req, file, cb) => {
    const originalUtf8 = decodeOriginalName(file.originalname);
    const ext = path.extname(originalUtf8).toLowerCase();
    const isAllowedMime =
      (file.mimetype && (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/'))) ||
      Boolean(getMediaTypeByExt(ext));
    if (!isAllowedMime) {
      return cb(new Error(`Định dạng file không được hỗ trợ: ${originalUtf8}`));
    }
    cb(null, true);
  }
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Static hosting for uploads, thumbnails, and the 3D frontend
app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '7d' }));
app.use('/thumbs', express.static(THUMBS_DIR, { maxAge: '7d' }));
app.use(express.static(PUBLIC_DIR));

// Real-time event stream (SSE)
app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write('event: connected\ndata: {"ok":true}\n\n');

  sseClients.add(res);
  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(res);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
});

// Server network & storage info (used for QR LAN URL and storage stats)
app.get('/api/server-info', async (_req, res) => {
  try {
    const payload = await buildFilesPayload();
    const customGlbPath = path.join(PUBLIC_DIR, 'models', 'be-bo.glb');
    res.json({
      ok: true,
      port: PORT,
      lanUrls: getLanUrls(PORT),
      totalCount: payload.totalCount,
      totalBytes: payload.totalBytes,
      hasCustomGlb: fs.existsSync(customGlbPath)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API /api/files: Read all images/videos in public/uploads/ for Bảo Tàng Bé Bơ
app.get('/api/files', async (_req, res) => {
  try {
    const payload = await buildFilesPayload();
    res.json({ ok: true, ...payload });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Không thể đọc thư mục public/uploads/' });
  }
});

// Upload images & videos directly into public/uploads/
app.post('/api/upload', upload.array('files', 50), async (req, res) => {
  try {
    const uploadedFiles = req.files || [];
    if (uploadedFiles.length === 0) {
      return res.status(400).json({ ok: false, error: 'Không có file ảnh hoặc video nào được gửi lên.' });
    }

    let thumbsMap = {};
    if (req.body && req.body.thumbs) {
      try {
        thumbsMap = JSON.parse(req.body.thumbs);
      } catch {
        thumbsMap = {};
      }
    }

    const uploadedItems = [];
    await withMetaLock(async () => {
      const meta = await readMeta();
      const requestedFolderId = req.body && req.body.folderId;
      const folderId = meta.folders.some((f) => f.id === requestedFolderId)
        ? requestedFolderId
        : (meta.folders[0] ? meta.folders[0].id : 'f-eating');

      const now = Date.now();
      for (let idx = 0; idx < uploadedFiles.length; idx++) {
        const f = uploadedFiles[idx];
        const originalName = decodeOriginalName(f.originalname);
        const relPath = f.filename;
        const ext = path.extname(relPath).toLowerCase();
        const mediaType = getMediaTypeByExt(ext) || (f.mimetype.startsWith('video/') ? 'video' : 'image');

        let thumbName = null;
        const thumbDataUrl = thumbsMap[originalName] || thumbsMap[String(idx)] || (req.body && req.body.thumbDataUrl);
        if (typeof thumbDataUrl === 'string' && thumbDataUrl.startsWith('data:image/')) {
          const base64Part = thumbDataUrl.split(',')[1];
          if (base64Part) {
            thumbName = `${path.basename(relPath, ext)}_${now}_${idx}.jpg`;
            await fsp.writeFile(path.join(THUMBS_DIR, thumbName), Buffer.from(base64Part, 'base64'));
          }
        }

        const title = path.basename(originalName, path.extname(originalName)) || relPath;
        const createdAt = now + idx;

        meta.files[relPath] = {
          id: encodeFileId(relPath),
          title,
          originalName,
          folderId,
          thumbName,
          createdAt
        };

        uploadedItems.push({
          id: encodeFileId(relPath),
          storedName: relPath,
          fileName: originalName,
          title,
          type: mediaType,
          size: f.size,
          url: `/uploads/${encodeURIComponent(relPath)}`,
          thumbUrl: thumbName ? `/thumbs/${encodeURIComponent(thumbName)}` : null,
          folderId,
          createdAt
        });
      }

      await writeMeta(meta);
    });

    broadcastEvent('media-updated', {
      action: 'upload',
      count: uploadedItems.length
    });

    res.json({ ok: true, uploaded: uploadedItems });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Update file metadata (move folder / rename title)
app.patch('/api/files/:id', async (req, res) => {
  try {
    const fileId = req.params.id;
    const relPath = Buffer.from(fileId, 'base64url').toString('utf8');
    const resolved = path.resolve(UPLOADS_DIR, relPath);
    if (!resolved.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(resolved)) {
      return res.status(404).json({ ok: false, error: 'Không tìm thấy file.' });
    }

    await withMetaLock(async () => {
      const meta = await readMeta();
      const existing = meta.files[relPath] || {
        id: fileId,
        title: path.basename(relPath, path.extname(relPath)),
        originalName: path.basename(relPath),
        folderId: meta.folders[0]?.id || 'f-eating',
        createdAt: Date.now()
      };

      if (req.body.folderId && meta.folders.some((f) => f.id === req.body.folderId)) {
        existing.folderId = req.body.folderId;
      }
      if (typeof req.body.title === 'string' && req.body.title.trim()) {
        existing.title = req.body.title.trim();
      }
      meta.files[relPath] = existing;
      await writeMeta(meta);
    });

    broadcastEvent('media-updated', { action: 'update', id: fileId });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Delete a file from public/uploads/
app.delete('/api/files/:id', async (req, res) => {
  try {
    const fileId = req.params.id;
    const relPath = Buffer.from(fileId, 'base64url').toString('utf8');
    const resolved = path.resolve(UPLOADS_DIR, relPath);
    if (!resolved.startsWith(UPLOADS_DIR + path.sep)) {
      return res.status(400).json({ ok: false, error: 'Đường dẫn không hợp lệ.' });
    }

    if (fs.existsSync(resolved)) {
      await fsp.unlink(resolved);
    }

    await withMetaLock(async () => {
      const meta = await readMeta();
      const entry = meta.files[relPath];
      if (entry && entry.thumbName) {
        const thumbPath = path.join(THUMBS_DIR, entry.thumbName);
        if (fs.existsSync(thumbPath)) {
          await fsp.unlink(thumbPath).catch(() => {});
        }
      }
      delete meta.files[relPath];
      await writeMeta(meta);
    });

    broadcastEvent('media-updated', { action: 'delete', id: fileId });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Force-download a file with original filename
app.get('/api/download/:id', async (req, res) => {
  try {
    const fileId = req.params.id;
    const relPath = Buffer.from(fileId, 'base64url').toString('utf8');
    const resolved = path.resolve(UPLOADS_DIR, relPath);
    if (!resolved.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(resolved)) {
      return res.status(404).send('Không tìm thấy file.');
    }
    const meta = await readMeta();
    const downloadName = (meta.files[relPath] && meta.files[relPath].originalName) || path.basename(relPath);
    res.download(resolved, downloadName);
  } catch (err) {
    res.status(500).send('Lỗi tải file.');
  }
});

// Folder management APIs
app.post('/api/folders', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const icon = String(req.body.icon || '🥒').trim() || '🥒';
    if (!name) {
      return res.status(400).json({ ok: false, error: 'Tên thư mục không được để trống.' });
    }

    let created;
    await withMetaLock(async () => {
      const meta = await readMeta();
      created = { id: `f_${Date.now()}`, name, icon };
      meta.folders.push(created);
      await writeMeta(meta);
    });

    broadcastEvent('media-updated', { action: 'folder-create' });
    res.json({ ok: true, folder: created });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.put('/api/folders/:id', async (req, res) => {
  try {
    const folderId = req.params.id;
    const name = String(req.body.name || '').trim();
    const icon = String(req.body.icon || '').trim();
    if (!name) {
      return res.status(400).json({ ok: false, error: 'Tên thư mục không được để trống.' });
    }

    let updated = null;
    await withMetaLock(async () => {
      const meta = await readMeta();
      const target = meta.folders.find((f) => f.id === folderId);
      if (target) {
        target.name = name;
        if (icon) target.icon = icon;
        updated = target;
        await writeMeta(meta);
      }
    });

    if (!updated) {
      return res.status(404).json({ ok: false, error: 'Không tìm thấy thư mục.' });
    }

    broadcastEvent('media-updated', { action: 'folder-update' });
    res.json({ ok: true, folder: updated });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/folders/:id', async (req, res) => {
  try {
    const folderId = req.params.id;
    let deleted = false;
    await withMetaLock(async () => {
      const meta = await readMeta();
      if (meta.folders.length <= 1) {
        throw new Error('Phải giữ lại ít nhất 1 thư mục trong Bảo Tàng.');
      }
      const nextFolders = meta.folders.filter((f) => f.id !== folderId);
      if (nextFolders.length === meta.folders.length) return;

      const fallbackId = nextFolders[0].id;
      for (const fileEntry of Object.values(meta.files)) {
        if (fileEntry.folderId === folderId) {
          fileEntry.folderId = fallbackId;
        }
      }
      meta.folders = nextFolders;
      await writeMeta(meta);
      deleted = true;
    });

    if (!deleted) {
      return res.status(404).json({ ok: false, error: 'Không tìm thấy thư mục.' });
    }

    broadcastEvent('media-updated', { action: 'folder-delete' });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Serve main 3D game page
app.get('/', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'Du-an-nuoi-Bo.html'));
});

// Error handler (including Multer upload errors)
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ ok: false, error: 'File vượt quá giới hạn 500MB.' });
    }
    return res.status(400).json({ ok: false, error: `Lỗi tải lên: ${err.message}` });
  }
  if (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Lỗi máy chủ.' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  const lanUrls = getLanUrls(PORT);
  console.log(`\n🐹 Nhà Của Bé Bơ Full-stack đang chạy tại: http://localhost:${PORT}`);
  if (lanUrls.length > 0) {
    console.log(`📱 Mở trên điện thoại cùng Wi-Fi: ${lanUrls[0]}`);
  }
  console.log(`📁 Thư mục tự lưu trữ ảnh/video: ${UPLOADS_DIR}\n`);
});
