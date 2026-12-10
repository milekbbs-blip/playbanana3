import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const IMG_EXT_RE = /\.(png|jpe?g|webp)$/i;
const EXPORT_EXT_RE = /\.(glb|mp4|webm)$/i;

const DEFAULT_DRIVE_IDS = {
  root: process.env.ATOS_DRIVE_ROOT_ID || '1d030AP0r2Yw2pbuB4Qkhm27LSD6PWm-w',
  input: process.env.ATOS_DRIVE_INPUT_ID || '1Udl7eXdRv13554EdPE6OxEqwZR092dKy',
  maps: process.env.ATOS_DRIVE_MAPS_ID || '1xLJkIsaTZuwszSTKPgpOb61eNKNAloG-',
  export: process.env.ATOS_DRIVE_EXPORT_ID || '17Q0x8tpOeVWWriPHtDerhWFL4zi9VCiF',
};

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.glb': 'model/gltf-binary',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.json': 'application/json',
};

export function detectRole(name = '') {
  const f = name.toLowerCase();
  if (/bgdepth|bg[_-]?depth|background[_-]?depth|pozadi[_-]?hloubk/.test(f)) return 'bgdepth';
  if (/background|(^|[^a-z])bg([^a-z]|$)|layer[_-]?0|pozadi/.test(f)) return 'background';
  if (/depth|disparity|hloubk/.test(f)) return 'depth';
  if (/normal/.test(f)) return 'normals';
  if (/seg|mask|instance/.test(f)) return 'segments';
  if (/colou?r|rgb|albedo|photo|foto|vstup|orig/.test(f)) return 'color';
  return 'color';
}

const ROLE_SUFFIX_RE =
  /[._-](bgdepth|bg[_-]?depth|background[_-]?depth|pozadi[_-]?hloubka?|background|bg|layer[_-]?0|pozadi|depth|disparity|hloubka|hloubkova|normals?|normalova|normaly|segments?|mask|instance|colou?r|rgb|albedo|photo|foto|vstup|orig)$/i;

const BARE_ROLE_RE =
  /^(bgdepth|bg[_-]?depth|background[_-]?depth|background|bg|depth|disparity|hloubka|normals?|normaly|segments?|mask|colou?r|rgb|photo|foto)$/i;

function extractSetAndRole(filename) {
  const stem = filename.replace(IMG_EXT_RE, '');
  if (BARE_ROLE_RE.test(stem)) {
    return { setId: 'default', role: detectRole(stem) };
  }
  const m = stem.match(ROLE_SUFFIX_RE);
  if (m && m.index > 0) {
    return { setId: stem.slice(0, m.index), role: detectRole(m[1]) };
  }
  return { setId: stem, role: 'color' };
}

function sanitizeName(name, fallback = 'file') {
  const base = path.basename(String(name || fallback)).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base || fallback;
}

function humanLabel(id) {
  let clean = id.replace(/_ie[ns]\d+$/i, '').replace(/-big$/i, '');
  clean = clean.replace(/[_-]+/g, ' ').trim();
  if (clean.length > 30) {
    const tail = clean.match(/\s(\d+)$/);
    clean = clean.slice(0, 21).trim() + '…' + (tail ? ` #${tail[1]}` : ' #1');
  }
  return clean.replace(/\b\w/g, c => c.toUpperCase());
}

async function hasGdrive() {
  try {
    await execFileAsync('gdrive', ['auth', 'status'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function driveList(folderId) {
  const { stdout } = await execFileAsync('gdrive', ['readonly', 'ls', folderId, '--max', '200', '--json'], {
    timeout: 20000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(stdout || '[]');
}

async function driveDownload(fileId, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await execFileAsync('gdrive', ['readonly', 'download', fileId, '--out', outPath], {
    timeout: 60000,
  });
}

async function driveUpsert(localPath, folderId, mimeType) {
  if (!(await hasGdrive())) return { synced: false, reason: 'gdrive unavailable' };
  const fileName = path.basename(localPath);
  const existing = await driveList(folderId);
  const match = existing.find(item => item.name === fileName && item.mimeType !== 'application/vnd.google-apps.folder');
  const args = match
    ? ['mutate', 'update', match.id, localPath, '--json']
    : ['mutate', 'upload', localPath, '--parent', folderId, '--json'];
  if (mimeType) args.push('--mime-type', mimeType);
  const { stdout } = await execFileAsync('gdrive', args, { timeout: 120000 });
  let info = null;
  try { info = JSON.parse(stdout); } catch { info = { raw: stdout.trim() }; }
  return { synced: true, action: match ? 'updated' : 'uploaded', fileName, info };
}

async function pullDriveFolder(folderId, localDir, recurseOneLevel = false) {
  const downloaded = [];
  const items = await driveList(folderId);
  for (const item of items) {
    if (item.mimeType === 'application/vnd.google-apps.folder') {
      if (recurseOneLevel) {
        const subDir = path.join(localDir, sanitizeName(item.name));
        fs.mkdirSync(subDir, { recursive: true });
        const subItems = await driveList(item.id);
        for (const sub of subItems) {
          if (sub.mimeType === 'application/vnd.google-apps.folder') continue;
          const dest = path.join(subDir, sanitizeName(sub.name));
          if (!fs.existsSync(dest)) {
            await driveDownload(sub.id, dest);
            downloaded.push(path.relative(localDir, dest));
          }
        }
      }
      continue;
    }
    if (item.mimeType?.startsWith('application/vnd.google-apps.')) continue;
    const dest = path.join(localDir, sanitizeName(item.name));
    if (!fs.existsSync(dest)) {
      await driveDownload(item.id, dest);
      downloaded.push(item.name);
    }
  }
  return downloaded;
}

function readRawBody(req, maxBytes = 250 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function runFfmpegEncode({ inputBuffer, inputFormat, outPath, fps }) {
  return new Promise((resolve, reject) => {
    const safeFps = Math.max(1, Math.min(120, Number(fps) || 30));
    const args = inputFormat === 'webm'
      ? [
          '-y', '-v', 'error',
          '-i', 'pipe:0',
          '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-r', String(safeFps),
          '-c:v', 'libx264', '-preset', 'fast', '-crf', '18',
          '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
          outPath,
        ]
      : [
          '-y', '-v', 'error',
          '-f', 'image2pipe', '-framerate', String(safeFps), '-vcodec', 'mjpeg',
          '-i', 'pipe:0',
          '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-c:v', 'libx264', '-preset', 'fast', '-crf', '18',
          '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
          outPath,
        ];
    const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
    const errChunks = [];
    proc.stderr.on('data', d => errChunks.push(d));
    proc.on('error', reject);
    proc.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(Buffer.concat(errChunks).toString('utf8') || `ffmpeg exited with ${code}`));
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(inputBuffer);
  });
}

export function atosStudioPlugin(options = {}) {
  const defaultRoot = fs.existsSync('/home/antigravity/Atos_3D_studio')
    ? '/home/antigravity/Atos_3D_studio'
    : path.resolve(process.cwd(), 'Atos_3D_studio');
  const studioRoot = path.resolve(options.studioRoot || process.env.ATOS_STUDIO_DIR || defaultRoot);
  const dirs = {
    input: path.join(studioRoot, '01_Vstup_Foto'),
    maps: path.join(studioRoot, '02_Mapy_NB3'),
    export: path.join(studioRoot, '03_Export_GLB'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });

  function fileUrl(relPath, mtimeMs) {
    return `/api/studio-file?rel=${encodeURIComponent(relPath)}&v=${Math.round(mtimeMs)}`;
  }

  function scanStudio() {
    const setsMap = new Map();
    const ensureSet = id => {
      if (!setsMap.has(id)) {
        setsMap.set(id, { id, label: humanLabel(id), updatedAt: 0, files: {}, relPaths: {} });
      }
      return setsMap.get(id);
    };

    // 1. Scan 02_Mapy_NB3 (both subfolders and flat prefix-grouped files)
    if (fs.existsSync(dirs.maps)) {
      const entries = fs.readdirSync(dirs.maps, { withFileTypes: true });
      // Subfolders take priority if present
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const subDir = path.join(dirs.maps, entry.name);
        const subFiles = fs.readdirSync(subDir, { withFileTypes: true });
        for (const sf of subFiles) {
          if (!sf.isFile() || !IMG_EXT_RE.test(sf.name)) continue;
          const full = path.join(subDir, sf.name);
          const st = fs.statSync(full);
          const role = detectRole(sf.name);
          const rel = path.posix.join('02_Mapy_NB3', entry.name, sf.name);
          const s = ensureSet(entry.name);
          s.files[role] = fileUrl(rel, st.mtimeMs);
          s.relPaths[role] = rel;
          if (st.mtimeMs > s.updatedAt) s.updatedAt = st.mtimeMs;
        }
      }
      // Flat files in 02_Mapy_NB3
      for (const entry of entries) {
        if (!entry.isFile() || !IMG_EXT_RE.test(entry.name)) continue;
        const full = path.join(dirs.maps, entry.name);
        const st = fs.statSync(full);
        const { setId, role } = extractSetAndRole(entry.name);
        const rel = path.posix.join('02_Mapy_NB3', entry.name);
        const s = ensureSet(setId);
        if (!s.files[role]) {
          s.files[role] = fileUrl(rel, st.mtimeMs);
          s.relPaths[role] = rel;
        }
        if (st.mtimeMs > s.updatedAt) s.updatedAt = st.mtimeMs;
      }
    }

    // 2. Scan 01_Vstup_Foto and pair color images with matching sets in 02_Mapy_NB3
    const inputPhotos = [];
    if (fs.existsSync(dirs.input)) {
      const entries = fs.readdirSync(dirs.input, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !IMG_EXT_RE.test(entry.name)) continue;
        const full = path.join(dirs.input, entry.name);
        const st = fs.statSync(full);
        const rel = path.posix.join('01_Vstup_Foto', entry.name);
        const stem = entry.name.replace(IMG_EXT_RE, '');
        const baseId = stem.replace(/[._-](colou?r|rgb|photo|foto|vstup|orig)$/i, '');
        const matchedSet = setsMap.get(baseId) || setsMap.get(stem);
        if (matchedSet && !matchedSet.files.color) {
          matchedSet.files.color = fileUrl(rel, st.mtimeMs);
          matchedSet.relPaths.color = rel;
        }
        inputPhotos.push({
          name: entry.name,
          setId: baseId,
          rel,
          url: fileUrl(rel, st.mtimeMs),
          updatedAt: st.mtimeMs,
          hasMaps: Boolean(matchedSet && (matchedSet.files.depth || matchedSet.files.normals)),
        });
      }
    }

    // 3. Scan 03_Export_GLB
    const exportsList = [];
    if (fs.existsSync(dirs.export)) {
      const entries = fs.readdirSync(dirs.export, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !EXPORT_EXT_RE.test(entry.name)) continue;
        const full = path.join(dirs.export, entry.name);
        const st = fs.statSync(full);
        const rel = path.posix.join('03_Export_GLB', entry.name);
        exportsList.push({
          name: entry.name,
          rel,
          size: st.size,
          updatedAt: st.mtimeMs,
          url: fileUrl(rel, st.mtimeMs),
          downloadUrl: `${fileUrl(rel, st.mtimeMs)}&download=1`,
        });
      }
      exportsList.sort((a, b) => b.updatedAt - a.updatedAt);
    }

    const sets = [...setsMap.values()]
      .map(s => ({ ...s, roles: Object.keys(s.files) }))
      .filter(s => s.roles.length > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));

    return {
      studioRoot,
      sets,
      inputPhotos: inputPhotos.sort((a, b) => b.updatedAt - a.updatedAt),
      exports: exportsList,
    };
  }

  function attachMiddleware(middlewares) {
    middlewares.use(async (req, res, next) => {
      if (!req.url || !req.url.startsWith('/api/')) return next();
      const urlObj = new URL(req.url, 'http://localhost');
      const pathname = urlObj.pathname;

      try {
        if (req.method === 'GET' && pathname === '/api/mapsets') {
          let syncResult = null;
          if (urlObj.searchParams.get('sync') === '1' && (await hasGdrive())) {
            try {
              const pulledInput = await pullDriveFolder(DEFAULT_DRIVE_IDS.input, dirs.input, false);
              const pulledMaps = await pullDriveFolder(DEFAULT_DRIVE_IDS.maps, dirs.maps, true);
              syncResult = { pulledInput, pulledMaps };
            } catch (err) {
              syncResult = { error: err.message };
            }
          }
          const state = scanStudio();
          return sendJson(res, 200, { ...state, syncResult });
        }

        if (req.method === 'GET' && pathname === '/api/exports') {
          return sendJson(res, 200, { exports: scanStudio().exports });
        }

        if (req.method === 'GET' && pathname === '/api/studio-file') {
          const rel = urlObj.searchParams.get('rel') || '';
          const resolved = path.resolve(studioRoot, rel);
          if (!resolved.startsWith(studioRoot + path.sep) || !fs.existsSync(resolved)) {
            return sendJson(res, 404, { error: 'File not found' });
          }
          const st = fs.statSync(resolved);
          if (!st.isFile()) return sendJson(res, 404, { error: 'Not a file' });
          const ext = path.extname(resolved).toLowerCase();
          const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
          res.setHeader('Content-Type', mime);
          res.setHeader('Cache-Control', 'no-cache');
          if (urlObj.searchParams.get('download') === '1') {
            res.setHeader('Content-Disposition', `attachment; filename="${path.basename(resolved)}"`);
          }
          // Support HTTP Range for MP4 playback
          const range = req.headers.range;
          if (range && (ext === '.mp4' || ext === '.webm')) {
            const m = range.match(/bytes=(\d+)-(\d*)/);
            if (m) {
              const start = Number(m[1]);
              const end = m[2] ? Number(m[2]) : st.size - 1;
              res.statusCode = 206;
              res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
              res.setHeader('Accept-Ranges', 'bytes');
              res.setHeader('Content-Length', end - start + 1);
              return fs.createReadStream(resolved, { start, end }).pipe(res);
            }
          }
          res.setHeader('Content-Length', st.size);
          return fs.createReadStream(resolved).pipe(res);
        }

        if (req.method === 'POST' && pathname === '/api/upload-photo') {
          const rawName = urlObj.searchParams.get('name') || `photo_${Date.now()}.png`;
          const fileName = sanitizeName(rawName, 'photo.png');
          const buf = await readRawBody(req, 50 * 1024 * 1024);
          if (!buf.length) return sendJson(res, 400, { error: 'Empty image payload' });
          const dest = path.join(dirs.input, fileName);
          fs.writeFileSync(dest, buf);
          let drive = null;
          if (urlObj.searchParams.get('syncDrive') !== '0') {
            const ext = path.extname(fileName).toLowerCase();
            try { drive = await driveUpsert(dest, DEFAULT_DRIVE_IDS.input, MIME_BY_EXT[ext]); }
            catch (err) { drive = { synced: false, error: err.message }; }
          }
          const rel = path.posix.join('01_Vstup_Foto', fileName);
          return sendJson(res, 200, {
            ok: true,
            name: fileName,
            rel,
            url: fileUrl(rel, Date.now()),
            drive,
          });
        }

        if (req.method === 'POST' && pathname === '/api/save-export') {
          const rawName = urlObj.searchParams.get('name') || `scene_${Date.now()}.glb`;
          const fileName = sanitizeName(rawName, 'scene.glb');
          const buf = await readRawBody(req, 250 * 1024 * 1024);
          if (!buf.length) return sendJson(res, 400, { error: 'Empty export payload' });
          const dest = path.join(dirs.export, fileName);
          fs.writeFileSync(dest, buf);
          const ext = path.extname(fileName).toLowerCase();
          let drive = null;
          if (urlObj.searchParams.get('syncDrive') !== '0') {
            try { drive = await driveUpsert(dest, DEFAULT_DRIVE_IDS.export, MIME_BY_EXT[ext]); }
            catch (err) { drive = { synced: false, error: err.message }; }
          }
          const st = fs.statSync(dest);
          const rel = path.posix.join('03_Export_GLB', fileName);
          return sendJson(res, 200, {
            ok: true,
            name: fileName,
            rel,
            size: st.size,
            url: fileUrl(rel, st.mtimeMs),
            downloadUrl: `${fileUrl(rel, st.mtimeMs)}&download=1`,
            drive,
          });
        }

        if (req.method === 'POST' && pathname === '/api/encode-mp4') {
          const rawName = urlObj.searchParams.get('name') || `flythrough_${Date.now()}.mp4`;
          const baseName = sanitizeName(rawName, 'flythrough.mp4').replace(/\.(webm|mp4)$/i, '') + '.mp4';
          const fps = Number(urlObj.searchParams.get('fps')) || 30;
          const inputFormat = urlObj.searchParams.get('inputFormat') === 'webm' ? 'webm' : 'mjpeg';
          const buf = await readRawBody(req, 250 * 1024 * 1024);
          if (!buf.length) return sendJson(res, 400, { error: 'Empty video frames payload' });
          const dest = path.join(dirs.export, baseName);
          await runFfmpegEncode({ inputBuffer: buf, inputFormat, outPath: dest, fps });
          let drive = null;
          if (urlObj.searchParams.get('syncDrive') !== '0') {
            try { drive = await driveUpsert(dest, DEFAULT_DRIVE_IDS.export, 'video/mp4'); }
            catch (err) { drive = { synced: false, error: err.message }; }
          }
          const st = fs.statSync(dest);
          const rel = path.posix.join('03_Export_GLB', baseName);
          return sendJson(res, 200, {
            ok: true,
            name: baseName,
            rel,
            size: st.size,
            url: fileUrl(rel, st.mtimeMs),
            downloadUrl: `${fileUrl(rel, st.mtimeMs)}&download=1`,
            drive,
          });
        }

        if ((req.method === 'POST' || req.method === 'GET') && pathname === '/api/sync-drive') {
          if (!(await hasGdrive())) {
            return sendJson(res, 503, { ok: false, error: 'gdrive CLI není přihlášené nebo dostupné.' });
          }
          const pulledInput = await pullDriveFolder(DEFAULT_DRIVE_IDS.input, dirs.input, false);
          const pulledMaps = await pullDriveFolder(DEFAULT_DRIVE_IDS.maps, dirs.maps, true);
          const pushed = [];
          for (const [folderKey, localDir, regex] of [
            ['input', dirs.input, IMG_EXT_RE],
            ['maps', dirs.maps, IMG_EXT_RE],
            ['export', dirs.export, EXPORT_EXT_RE],
          ]) {
            for (const entry of fs.readdirSync(localDir, { withFileTypes: true })) {
              if (!entry.isFile() || !regex.test(entry.name)) continue;
              const full = path.join(localDir, entry.name);
              const ext = path.extname(entry.name).toLowerCase();
              const r = await driveUpsert(full, DEFAULT_DRIVE_IDS[folderKey], MIME_BY_EXT[ext]);
              pushed.push({ folder: folderKey, file: entry.name, action: r.action });
            }
          }
          return sendJson(res, 200, { ok: true, pulledInput, pulledMaps, pushed, ...scanStudio() });
        }

        if (req.method === 'GET' && pathname === '/api/rpc-chunk') {
          const id = urlObj.searchParams.get('id') || '';
          const seq = Number(urlObj.searchParams.get('seq') || 0);
          const d = urlObj.searchParams.get('d') || '';
          if (!id) return sendJson(res, 400, { ok: false, error: 'Missing id' });
          if (!wsUploads.has(id)) wsUploads.set(id, []);
          wsUploads.get(id)[seq] = Buffer.from(d, 'base64url');
          return sendJson(res, 200, { ok: true, seq });
        }

        if (req.method === 'GET' && pathname === '/api/rpc-commit') {
          const msg = {
            id: urlObj.searchParams.get('id') || '',
            op: urlObj.searchParams.get('op') || '',
            name: urlObj.searchParams.get('name') || '',
            fps: Number(urlObj.searchParams.get('fps') || 30),
            inputFormat: urlObj.searchParams.get('inputFormat') || 'mjpeg',
            syncDrive: urlObj.searchParams.get('syncDrive') !== '0',
          };
          const out = await executeChunkedCommit(msg);
          return sendJson(res, out.ok ? 200 : 500, out);
        }

        return sendJson(res, 404, { error: `Unknown endpoint ${pathname}` });
      } catch (err) {
        console.error('[AtosStudioPlugin]', err);
        return sendJson(res, 500, { error: err.message });
      }
    });
  }

  // Chunked RPC store shared by Vite WebSocket and HTTP GET fallback
  const wsUploads = new Map();

  async function executeChunkedCommit(msg) {
    if (!msg || !msg.id) return { ok: false, error: 'Missing id' };
    const parts = wsUploads.get(msg.id) || [];
    wsUploads.delete(msg.id);
    try {
      const buf = Buffer.concat(parts.filter(Boolean));
      if (!buf.length) throw new Error('Empty payload');
      if (msg.op === 'save-export') {
        const fileName = sanitizeName(msg.name || `scene_${Date.now()}.glb`, 'scene.glb');
        const dest = path.join(dirs.export, fileName);
        fs.writeFileSync(dest, buf);
        const ext = path.extname(fileName).toLowerCase();
        let drive = null;
        if (msg.syncDrive !== false) {
          try { drive = await driveUpsert(dest, DEFAULT_DRIVE_IDS.export, MIME_BY_EXT[ext]); }
          catch (err) { drive = { synced: false, error: err.message }; }
        }
        const st = fs.statSync(dest);
        const rel = path.posix.join('03_Export_GLB', fileName);
        return {
          id: msg.id,
          ok: true,
          name: fileName,
          rel,
          size: st.size,
          url: fileUrl(rel, st.mtimeMs),
          downloadUrl: `${fileUrl(rel, st.mtimeMs)}&download=1`,
          drive,
          exports: scanStudio().exports,
        };
      }
      if (msg.op === 'encode-mp4') {
        const baseName = sanitizeName(msg.name || `flythrough_${Date.now()}.mp4`, 'flythrough.mp4')
          .replace(/\.(webm|mp4)$/i, '') + '.mp4';
        const fps = Number(msg.fps) || 30;
        const dest = path.join(dirs.export, baseName);
        await runFfmpegEncode({
          inputBuffer: buf,
          inputFormat: msg.inputFormat === 'webm' ? 'webm' : 'mjpeg',
          outPath: dest,
          fps,
        });
        let drive = null;
        if (msg.syncDrive !== false) {
          try { drive = await driveUpsert(dest, DEFAULT_DRIVE_IDS.export, 'video/mp4'); }
          catch (err) { drive = { synced: false, error: err.message }; }
        }
        const st = fs.statSync(dest);
        const rel = path.posix.join('03_Export_GLB', baseName);
        return {
          id: msg.id,
          ok: true,
          name: baseName,
          rel,
          size: st.size,
          url: fileUrl(rel, st.mtimeMs),
          downloadUrl: `${fileUrl(rel, st.mtimeMs)}&download=1`,
          drive,
          exports: scanStudio().exports,
        };
      }
      if (msg.op === 'upload-photo') {
        const fileName = sanitizeName(msg.name || `photo_${Date.now()}.png`, 'photo.png');
        const dest = path.join(dirs.input, fileName);
        fs.writeFileSync(dest, buf);
        const ext = path.extname(fileName).toLowerCase();
        let drive = null;
        if (msg.syncDrive !== false) {
          try { drive = await driveUpsert(dest, DEFAULT_DRIVE_IDS.input, MIME_BY_EXT[ext]); }
          catch (err) { drive = { synced: false, error: err.message }; }
        }
        const rel = path.posix.join('01_Vstup_Foto', fileName);
        return { id: msg.id, ok: true, name: fileName, rel, url: fileUrl(rel, Date.now()), drive, ...scanStudio() };
      }
      throw new Error(`Unknown RPC op: ${msg.op}`);
    } catch (err) {
      return { id: msg.id, ok: false, error: err.message };
    }
  }

  async function performFullDriveSync() {
    if (!(await hasGdrive())) {
      throw new Error('gdrive CLI není přihlášené nebo dostupné.');
    }
    const pulledInput = await pullDriveFolder(DEFAULT_DRIVE_IDS.input, dirs.input, false);
    const pulledMaps = await pullDriveFolder(DEFAULT_DRIVE_IDS.maps, dirs.maps, true);
    const pushed = [];
    for (const [folderKey, localDir, regex] of [
      ['input', dirs.input, IMG_EXT_RE],
      ['maps', dirs.maps, IMG_EXT_RE],
      ['export', dirs.export, EXPORT_EXT_RE],
    ]) {
      for (const entry of fs.readdirSync(localDir, { withFileTypes: true })) {
        if (!entry.isFile() || !regex.test(entry.name)) continue;
        const full = path.join(localDir, entry.name);
        const ext = path.extname(entry.name).toLowerCase();
        const r = await driveUpsert(full, DEFAULT_DRIVE_IDS[folderKey], MIME_BY_EXT[ext]);
        pushed.push({ folder: folderKey, file: entry.name, action: r.action });
      }
    }
    return { ok: true, pulledInput, pulledMaps, pushed, ...scanStudio() };
  }

  function attachWsRpc(ws) {
    if (!ws || typeof ws.on !== 'function') return;
    const reply = (client, event, payload) => {
      if (client && typeof client.send === 'function') client.send(event, payload);
      else ws.send(event, payload);
    };
    ws.on('atos:ping', (msg, client) => reply(client, 'atos:pong', msg));
    ws.on('atos:mapsets', async (msg, client) => {
      try {
        reply(client, 'atos:done', { id: msg?.id, ok: true, ...scanStudio() });
      } catch (err) {
        reply(client, 'atos:done', { id: msg?.id, ok: false, error: err.message });
      }
    });
    ws.on('atos:read-file', async (msg, client) => {
      try {
        const rel = String(msg?.rel || '');
        const resolved = path.resolve(studioRoot, rel);
        if (!resolved.startsWith(studioRoot + path.sep) || !fs.existsSync(resolved)) {
          throw new Error('File not found');
        }
        const ext = path.extname(resolved).toLowerCase();
        const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
        const buf = fs.readFileSync(resolved);
        const step = 96 * 1024; // ~128 KB base64 per WS message
        let seq = 0;
        for (let off = 0; off < buf.length; off += step) {
          reply(client, 'atos:file-chunk', {
            id: msg?.id,
            seq: seq++,
            b64: buf.subarray(off, off + step).toString('base64'),
          });
        }
        reply(client, 'atos:done', { id: msg?.id, ok: true, mime, totalChunks: seq });
      } catch (err) {
        reply(client, 'atos:done', { id: msg?.id, ok: false, error: err.message });
      }
    });
    ws.on('atos:sync-drive', async (msg, client) => {
      try {
        const res = await performFullDriveSync();
        reply(client, 'atos:done', { id: msg?.id, ...res });
      } catch (err) {
        reply(client, 'atos:done', { id: msg?.id, ok: false, error: err.message });
      }
    });
    ws.on('atos:chunk', (msg) => {
      if (!msg || !msg.id) return;
      if (!wsUploads.has(msg.id)) wsUploads.set(msg.id, []);
      wsUploads.get(msg.id)[msg.seq] = Buffer.from(msg.b64, 'base64');
    });

    ws.on('atos:commit', async (msg, client) => {
      const out = await executeChunkedCommit(msg);
      reply(client, 'atos:done', out);
    });
  }

  return {
    name: 'atos-3d-studio-plugin',
    configureServer(server) {
      attachMiddleware(server.middlewares);
      attachWsRpc(server.ws);
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares);
    },
  };
}
