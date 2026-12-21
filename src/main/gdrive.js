// Google Drive integration for Lectern.
// Supports two connection modes behind one unified interface:
//   1. 'folder' — Google Drive for Desktop (or any synced cloud folder): auto-detects My Drive /
//      Shared Drives with zero API/OAuth setup and works offline during services.
//   2. 'oauth'  — Direct Google Drive API v3 (OAuth 2.0 + PKCE via loopback redirect): works on
//      any computer without Google Drive for Desktop installed.
//
// Inside the chosen Drive root, Lectern keeps a single folder (default "Lectern") containing:
//   - Services/*.lectern       Service files (self-contained songs + referencedMedia manifest)
//   - Media/*                  Images, videos, and PowerPoint slide images referenced by services
//   - Library/library-sync.json  Merged song library, folders, and text presets
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

const MEDIA_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|mp4|mov|m4v|webm|mkv)$/i;
const PPTX_EXT_RE = /\.pptx?$/i;
const SONG_EXT_RE = /\.txt$/i;
const SERVICE_EXT_RE = /\.lectern$/i;

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const OAUTH_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_TOKEN = 'https://oauth2.googleapis.com/token';
const OAUTH_SCOPE = 'https://www.googleapis.com/auth/drive';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

function fileKind(name, isDir) {
  if (isDir) return 'folder';
  if (SERVICE_EXT_RE.test(name)) return 'service';
  if (PPTX_EXT_RE.test(name)) return 'pptx';
  if (MEDIA_EXT_RE.test(name)) return /\.(mp4|mov|m4v|webm|mkv)$/i.test(name) ? 'video' : 'image';
  if (SONG_EXT_RE.test(name)) return 'song';
  return 'other';
}

function sanitizeFileName(name, ext) {
  let clean = String(name || 'Service').trim().replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').slice(0, 100);
  if (!clean) clean = 'Service';
  if (ext && !clean.toLowerCase().endsWith(ext.toLowerCase())) clean += ext;
  return clean;
}

// Collects every local media filename referenced by a service (backgrounds, per-slide bgChanges,
// media items, PowerPoint picture slides, service default background, and prop logo image).
function collectServiceMedia(service, settings) {
  const out = new Set();
  const add = (v) => {
    if (!v || typeof v !== 'string') return;
    if (v.startsWith('preset:') || v.startsWith('input:')) return;
    out.add(path.basename(v));
  };
  if (settings) {
    add(settings.defaultBackground);
    if (settings.prop) add(settings.prop.image);
  }
  for (const it of (service && service.items) || []) {
    add(it.background);
    if (it.bgChanges && typeof it.bgChanges === 'object') {
      for (const v of Object.values(it.bgChanges)) add(v);
    }
    if (it.type === 'media') add(it.media);
    if (it.type === 'deck' && Array.isArray(it.slides)) {
      for (const s of it.slides) add(s);
    }
  }
  return Array.from(out).sort();
}

// Scans standard Google Drive for Desktop mount locations on Windows, macOS, and Linux.
function detectDriveFolders() {
  const found = [];
  const seen = new Set();
  const push = (label, dir) => {
    try {
      const resolved = path.resolve(dir);
      if (seen.has(resolved)) return;
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        seen.add(resolved);
        found.push({ label, path: resolved });
      }
    } catch { /* ignore inaccessible drives */ }
  };

  const home = os.homedir();
  if (process.platform === 'win32') {
    // Google Drive for Desktop typically mounts on G:\ (or any drive letter D:-Z:)
    for (let code = 68; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      push(letter + ':\\My Drive (Google Drive)', letter + ':\\My Drive');
      push(letter + ':\\Shared drives (Google Drive)', letter + ':\\Shared drives');
    }
    push('Google Drive (Home)', path.join(home, 'Google Drive'));
    push('My Drive (Home)', path.join(home, 'My Drive'));
  } else if (process.platform === 'darwin') {
    const cs = path.join(home, 'Library', 'CloudStorage');
    try {
      if (fs.existsSync(cs)) {
        for (const entry of fs.readdirSync(cs)) {
          if (!/^GoogleDrive/i.test(entry)) continue;
          const base = path.join(cs, entry);
          const acct = entry.replace(/^GoogleDrive-?/i, '') || 'Google Drive';
          push('My Drive (' + acct + ')', path.join(base, 'My Drive'));
          push('Shared drives (' + acct + ')', path.join(base, 'Shared drives'));
        }
      }
    } catch { /* ignore */ }
    push('Google Drive', path.join(home, 'Google Drive'));
  } else {
    push('Google Drive', path.join(home, 'Google Drive'));
    push('Google Drive', path.join(home, 'google-drive'));
  }
  return found;
}

// Merge two arrays of { id, updatedAt? } items without silently dropping items added on another PC.
function mergeById(localList, remoteList) {
  const map = new Map();
  let added = 0;
  let updated = 0;
  for (const item of localList || []) {
    if (item && item.id) map.set(item.id, { ...item });
  }
  for (const r of remoteList || []) {
    if (!r || !r.id) continue;
    const l = map.get(r.id);
    if (!l) {
      map.set(r.id, { ...r });
      added++;
    } else {
      const lt = Number(l.updatedAt) || 0;
      const rt = Number(r.updatedAt) || 0;
      if (rt > lt) {
        map.set(r.id, { ...l, ...r });
        updated++;
      }
    }
  }
  return { list: Array.from(map.values()), added, updated };
}

function mergeStringLists(a, b) {
  const seen = new Map();
  for (const x of [...(a || []), ...(b || [])]) {
    const s = String(x || '').trim();
    if (!s) continue;
    const k = s.toLowerCase();
    if (!seen.has(k)) seen.set(k, s);
  }
  return Array.from(seen.values()).sort((x, y) => x.localeCompare(y));
}

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function createPkce() {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

class GoogleDriveManager {
  constructor({ getConfig, saveConfig, openExternal, log }) {
    this.getConfig = getConfig;
    this.saveConfig = saveConfig;
    this.openExternal = openExternal;
    this.log = log || { info() {}, warn() {}, error() {} };
    this.lastSync = null;
    this.lastError = null;
    this._folderIdCache = new Map();
  }

  cfg() {
    const c = this.getConfig() || {};
    return {
      mode: c.mode === 'oauth' ? 'oauth' : 'folder',
      folderPath: c.folderPath || '',
      lecternFolder: String(c.lecternFolder || 'Lectern').trim() || 'Lectern',
      clientId: String(c.clientId || '').trim(),
      clientSecret: String(c.clientSecret || '').trim(),
      tokens: c.tokens || null,
      accountEmail: c.accountEmail || '',
      autoSyncLibrary: c.autoSyncLibrary !== false,
    };
  }

  // Resolve the active folder path (explicitly configured or auto-detected).
  effectiveFolderPath(c = this.cfg()) {
    if (c.folderPath && fs.existsSync(c.folderPath)) return c.folderPath;
    const detected = detectDriveFolders();
    return detected.length ? detected[0].path : '';
  }

  status() {
    const c = this.cfg();
    const detected = detectDriveFolders();
    if (c.mode === 'oauth') {
      const connected = !!(c.tokens && (c.tokens.refresh_token || c.tokens.access_token) && c.clientId);
      return {
        mode: 'oauth',
        connected,
        label: connected ? ('Google Drive (' + (c.accountEmail || 'Signed in') + ')') : 'Google Drive (not signed in)',
        accountEmail: c.accountEmail || '',
        hasClientId: !!c.clientId,
        hasClientSecret: !!c.clientSecret,
        lecternFolder: c.lecternFolder,
        folderPath: c.folderPath,
        detectedFolders: detected,
        autoSyncLibrary: c.autoSyncLibrary,
        lastSync: this.lastSync,
        error: this.lastError,
      };
    }
    const root = this.effectiveFolderPath(c);
    const connected = !!root;
    return {
      mode: 'folder',
      connected,
      label: connected ? path.join(root, c.lecternFolder) : 'Google Drive folder not found',
      folderPath: root,
      configuredFolderPath: c.folderPath,
      lecternFolder: c.lecternFolder,
      accountEmail: c.accountEmail || '',
      hasClientId: !!c.clientId,
      hasClientSecret: !!c.clientSecret,
      detectedFolders: detected,
      autoSyncLibrary: c.autoSyncLibrary,
      lastSync: this.lastSync,
      error: this.lastError,
    };
  }

  // ---------- OAuth 2.0 + PKCE ----------
  async signIn() {
    const c = this.cfg();
    if (!c.clientId) throw new Error('Enter your Google OAuth Client ID first.');
    const { verifier, challenge } = createPkce();
    const state = base64url(crypto.randomBytes(16));

    const { code, redirectUri } = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { server.close(); } catch { /* ignore */ }
        fn(val);
      };
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
        const err = u.searchParams.get('error');
        const gotState = u.searchParams.get('state');
        const authCode = u.searchParams.get('code');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (err || gotState !== state || !authCode) {
          res.end('<html><body style="font-family:sans-serif;background:#0b0e13;color:#edf0f5;padding:40px"><h2>Google sign-in cancelled</h2><p>You can close this tab and return to Lectern.</p></body></html>');
          done(reject, new Error(err ? 'Google sign-in failed: ' + err : 'Invalid sign-in response.'));
          return;
        }
        res.end('<html><body style="font-family:sans-serif;background:#0b0e13;color:#edf0f5;padding:40px"><h2>Connected to Google Drive</h2><p>You can close this tab and return to Lectern.</p></body></html>');
        done(resolve, { code: authCode, redirectUri: 'http://127.0.0.1:' + server.address().port + '/callback' });
      });
      server.on('error', (e) => done(reject, e));
      server.listen(0, '127.0.0.1', () => {
        const redirect = 'http://127.0.0.1:' + server.address().port + '/callback';
        const authUrl = OAUTH_AUTH + '?' + new URLSearchParams({
          client_id: c.clientId,
          redirect_uri: redirect,
          response_type: 'code',
          scope: OAUTH_SCOPE,
          access_type: 'offline',
          prompt: 'consent',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state,
        }).toString();
        this.openExternal(authUrl);
      });
      const timer = setTimeout(() => done(reject, new Error('Google sign-in timed out after 3 minutes.')), 3 * 60000);
    });

    const body = new URLSearchParams({
      code,
      client_id: c.clientId,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    });
    if (c.clientSecret) body.set('client_secret', c.clientSecret);
    const resp = await fetch(OAUTH_TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const tok = await resp.json();
    if (!resp.ok || !tok.access_token) {
      throw new Error('Could not complete Google sign-in: ' + (tok.error_description || tok.error || resp.status));
    }
    const tokens = {
      access_token: tok.access_token,
      refresh_token: tok.refresh_token || (c.tokens && c.tokens.refresh_token) || '',
      expiry: Date.now() + Math.max(60, (tok.expires_in || 3600) - 120) * 1000,
    };

    let accountEmail = '';
    try {
      const meResp = await fetch(DRIVE_API + '/about?fields=user(emailAddress,displayName)', {
        headers: { Authorization: 'Bearer ' + tokens.access_token },
      });
      if (meResp.ok) {
        const me = await meResp.json();
        accountEmail = (me.user && (me.user.emailAddress || me.user.displayName)) || '';
      }
    } catch { /* optional */ }

    this._folderIdCache.clear();
    this.lastError = null;
    this.saveConfig({ mode: 'oauth', tokens, accountEmail });
    return { email: accountEmail };
  }

  signOut() {
    this._folderIdCache.clear();
    this.saveConfig({ tokens: null, accountEmail: '' });
    return true;
  }

  async accessToken() {
    const c = this.cfg();
    if (!c.tokens || (!c.tokens.access_token && !c.tokens.refresh_token)) {
      throw new Error('Sign in to Google Drive first.');
    }
    if (c.tokens.access_token && c.tokens.expiry && Date.now() < c.tokens.expiry) {
      return c.tokens.access_token;
    }
    if (!c.tokens.refresh_token) throw new Error('Google Drive session expired. Please sign in again.');
    const body = new URLSearchParams({
      client_id: c.clientId,
      refresh_token: c.tokens.refresh_token,
      grant_type: 'refresh_token',
    });
    if (c.clientSecret) body.set('client_secret', c.clientSecret);
    const resp = await fetch(OAUTH_TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const tok = await resp.json();
    if (!resp.ok || !tok.access_token) {
      throw new Error('Google Drive token refresh failed: ' + (tok.error_description || tok.error || resp.status) + '. Please sign in again.');
    }
    const nextTokens = {
      access_token: tok.access_token,
      refresh_token: tok.refresh_token || c.tokens.refresh_token,
      expiry: Date.now() + Math.max(60, (tok.expires_in || 3600) - 120) * 1000,
    };
    this.saveConfig({ tokens: nextTokens });
    return nextTokens.access_token;
  }

  async apiJSON(url, opts = {}) {
    const token = await this.accessToken();
    const resp = await fetch(url, {
      ...opts,
      headers: { Authorization: 'Bearer ' + token, ...(opts.headers || {}) },
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error('Google Drive request failed (' + resp.status + '): ' + txt.slice(0, 200));
    }
    return resp.json();
  }

  async ensureDriveSubfolder(name, parentId = 'root') {
    const cacheKey = parentId + '/' + name;
    if (this._folderIdCache.has(cacheKey)) return this._folderIdCache.get(cacheKey);
    const escaped = name.replace(/'/g, "\\'");
    const q = `name = '${escaped}' and mimeType = '${FOLDER_MIME}' and '${parentId}' in parents and trashed = false`;
    const res = await this.apiJSON(DRIVE_API + '/files?' + new URLSearchParams({
      q, fields: 'files(id,name)', pageSize: '5', includeItemsFromAllDrives: 'true', supportsAllDrives: 'true',
    }));
    let id = res.files && res.files[0] && res.files[0].id;
    if (!id) {
      const created = await this.apiJSON(DRIVE_API + '/files?supportsAllDrives=true&fields=id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
      });
      id = created.id;
    }
    this._folderIdCache.set(cacheKey, id);
    return id;
  }

  async ensureDriveFolders() {
    const c = this.cfg();
    const rootId = await this.ensureDriveSubfolder(c.lecternFolder, 'root');
    const [servicesId, mediaId, libraryId] = await Promise.all([
      this.ensureDriveSubfolder('Services', rootId),
      this.ensureDriveSubfolder('Media', rootId),
      this.ensureDriveSubfolder('Library', rootId),
    ]);
    return { rootId, servicesId, mediaId, libraryId };
  }

  async findDriveFileByName(name, parentId) {
    const escaped = name.replace(/'/g, "\\'");
    const q = `name = '${escaped}' and '${parentId}' in parents and trashed = false`;
    const res = await this.apiJSON(DRIVE_API + '/files?' + new URLSearchParams({
      q, fields: 'files(id,name,modifiedTime,size,mimeType)', pageSize: '5', includeItemsFromAllDrives: 'true', supportsAllDrives: 'true',
    }));
    return (res.files && res.files[0]) || null;
  }

  async uploadDriveFile({ name, parentId, existingId, buffer, contentType = 'application/octet-stream' }) {
    const token = await this.accessToken();
    const boundary = 'lectern_' + crypto.randomBytes(12).toString('hex');
    const meta = existingId ? { name } : { name, parents: [parentId] };
    const head = Buffer.from(
      '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(meta) + '\r\n--' + boundary + '\r\nContent-Type: ' + contentType + '\r\n\r\n'
    );
    const tail = Buffer.from('\r\n--' + boundary + '--');
    const body = Buffer.concat([head, Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer), tail]);
    const url = existingId
      ? `${DRIVE_UPLOAD}/files/${encodeURIComponent(existingId)}?uploadType=multipart&supportsAllDrives=true&fields=id,name,modifiedTime,size`
      : `${DRIVE_UPLOAD}/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,modifiedTime,size`;
    const resp = await fetch(url, {
      method: existingId ? 'PATCH' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'multipart/related; boundary=' + boundary },
      body,
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error('Upload to Google Drive failed (' + resp.status + '): ' + txt.slice(0, 200));
    }
    return resp.json();
  }

  async downloadDriveBuffer(fileId) {
    const token = await this.accessToken();
    const resp = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, {
      headers: { Authorization: 'Bearer ' + token },
    });
    if (!resp.ok) throw new Error('Could not download file from Google Drive (' + resp.status + ').');
    return Buffer.from(await resp.arrayBuffer());
  }

  // ---------- Folder-mode paths ----------
  ensureLocalDirs() {
    const c = this.cfg();
    const root = this.effectiveFolderPath(c);
    if (!root) throw new Error('Google Drive folder not found. Install Google Drive for Desktop or choose a synced folder in Google Drive settings.');
    const base = path.join(root, c.lecternFolder);
    const servicesDir = path.join(base, 'Services');
    const mediaDir = path.join(base, 'Media');
    const libraryDir = path.join(base, 'Library');
    fs.mkdirSync(servicesDir, { recursive: true });
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.mkdirSync(libraryDir, { recursive: true });
    return { root, base, servicesDir, mediaDir, libraryDir };
  }

  // ---------- Unified Operations ----------
  async listServices() {
    const c = this.cfg();
    if (c.mode === 'oauth') {
      const { servicesId } = await this.ensureDriveFolders();
      const q = `'${servicesId}' in parents and trashed = false and mimeType != '${FOLDER_MIME}'`;
      const res = await this.apiJSON(DRIVE_API + '/files?' + new URLSearchParams({
        q, fields: 'files(id,name,modifiedTime,size)', orderBy: 'modifiedTime desc', pageSize: '100',
        includeItemsFromAllDrives: 'true', supportsAllDrives: 'true',
      }));
      return (res.files || [])
        .filter((f) => SERVICE_EXT_RE.test(f.name))
        .map((f) => ({ id: f.id, name: f.name, modifiedTime: Date.parse(f.modifiedTime) || 0, size: Number(f.size) || 0 }));
    }
    const { servicesDir } = this.ensureLocalDirs();
    return fs.readdirSync(servicesDir)
      .filter((f) => SERVICE_EXT_RE.test(f))
      .map((name) => {
        const full = path.join(servicesDir, name);
        const st = fs.statSync(full);
        return { id: full, name, modifiedTime: Math.floor(st.mtimeMs), size: st.size };
      })
      .sort((a, b) => b.modifiedTime - a.modifiedTime);
  }

  async saveService({ serviceName, payload, referencedMedia, localMediaDir, knownModifiedTime, force = false }) {
    const c = this.cfg();
    const fileName = sanitizeFileName(serviceName || 'Service', '.lectern');
    const mediaNames = Array.from(new Set(referencedMedia || []));
    const fullPayload = { ...payload, referencedMedia: mediaNames };
    const jsonBuf = Buffer.from(JSON.stringify(fullPayload, null, 1), 'utf8');
    const uploadedMedia = [];

    if (c.mode === 'oauth') {
      const { servicesId, mediaId } = await this.ensureDriveFolders();
      const existing = await this.findDriveFileByName(fileName, servicesId);
      if (existing && !force && knownModifiedTime) {
        const remoteMs = Date.parse(existing.modifiedTime) || 0;
        if (remoteMs > knownModifiedTime + 2000) {
          return { conflict: true, name: fileName, id: existing.id, remoteModifiedTime: remoteMs };
        }
      }
      // Upload any referenced media files that are not already on Drive with the same size.
      for (const m of mediaNames) {
        const src = path.join(localMediaDir, path.basename(m));
        if (!fs.existsSync(src)) continue;
        const st = fs.statSync(src);
        const remote = await this.findDriveFileByName(path.basename(m), mediaId);
        if (remote && Number(remote.size) === st.size) continue;
        await this.uploadDriveFile({
          name: path.basename(m),
          parentId: mediaId,
          existingId: remote ? remote.id : null,
          buffer: fs.readFileSync(src),
        });
        uploadedMedia.push(path.basename(m));
      }
      const saved = await this.uploadDriveFile({
        name: fileName,
        parentId: servicesId,
        existingId: existing ? existing.id : null,
        buffer: jsonBuf,
        contentType: 'application/json',
      });
      this.lastSync = Date.now();
      this.lastError = null;
      return { conflict: false, id: saved.id, name: saved.name, modifiedTime: Date.parse(saved.modifiedTime) || Date.now(), uploadedMedia };
    }

    // Folder sync mode (Google Drive for Desktop)
    const { servicesDir, mediaDir } = this.ensureLocalDirs();
    const target = path.join(servicesDir, fileName);
    if (fs.existsSync(target) && !force && knownModifiedTime) {
      const remoteMs = Math.floor(fs.statSync(target).mtimeMs);
      if (remoteMs > knownModifiedTime + 2000) {
        return { conflict: true, name: fileName, id: target, remoteModifiedTime: remoteMs };
      }
    }
    for (const m of mediaNames) {
      const base = path.basename(m);
      const src = path.join(localMediaDir, base);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(mediaDir, base);
      const srcStat = fs.statSync(src);
      if (fs.existsSync(dst)) {
        const dstStat = fs.statSync(dst);
        if (dstStat.size === srcStat.size && Math.abs(dstStat.mtimeMs - srcStat.mtimeMs) < 2000) continue;
      }
      fs.copyFileSync(src, dst);
      uploadedMedia.push(base);
    }
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, jsonBuf);
    fs.renameSync(tmp, target);
    const savedStat = fs.statSync(target);
    this.lastSync = Date.now();
    this.lastError = null;
    return { conflict: false, id: target, name: fileName, modifiedTime: Math.floor(savedStat.mtimeMs), uploadedMedia };
  }

  async openService({ id, localMediaDir }) {
    const c = this.cfg();
    let raw, name, modifiedTime;
    if (c.mode === 'oauth') {
      const meta = await this.apiJSON(`${DRIVE_API}/files/${encodeURIComponent(id)}?fields=id,name,modifiedTime&supportsAllDrives=true`);
      name = meta.name;
      modifiedTime = Date.parse(meta.modifiedTime) || Date.now();
      raw = (await this.downloadDriveBuffer(id)).toString('utf8');
    } else {
      if (!fs.existsSync(id)) throw new Error('Service file not found in Google Drive folder.');
      name = path.basename(id);
      modifiedTime = Math.floor(fs.statSync(id).mtimeMs);
      raw = fs.readFileSync(id, 'utf8');
    }

    const data = JSON.parse(raw);
    if (data.format !== 'lectern-service') throw new Error('That file is not a Lectern service.');
    const needed = new Set([
      ...(Array.isArray(data.referencedMedia) ? data.referencedMedia : []),
      ...collectServiceMedia(data.service, null),
    ]);
    const downloadedMedia = [];
    const missingMedia = [];

    if (needed.size) {
      if (c.mode === 'oauth') {
        const { mediaId } = await this.ensureDriveFolders();
        for (const m of needed) {
          const base = path.basename(m);
          const localPath = path.join(localMediaDir, base);
          if (fs.existsSync(localPath)) continue;
          const remote = await this.findDriveFileByName(base, mediaId);
          if (!remote) { missingMedia.push(base); continue; }
          const buf = await this.downloadDriveBuffer(remote.id);
          fs.writeFileSync(localPath, buf);
          downloadedMedia.push(base);
        }
      } else {
        const { mediaDir } = this.ensureLocalDirs();
        for (const m of needed) {
          const base = path.basename(m);
          const localPath = path.join(localMediaDir, base);
          if (fs.existsSync(localPath)) continue;
          const remotePath = path.join(mediaDir, base);
          if (!fs.existsSync(remotePath)) { missingMedia.push(base); continue; }
          fs.copyFileSync(remotePath, localPath);
          downloadedMedia.push(base);
        }
      }
    }

    this.lastSync = Date.now();
    this.lastError = null;
    return { id, name, modifiedTime, data, downloadedMedia, missingMedia };
  }

  async syncLibrary({ songs, songFolders, mediaFolders, mediaFolder, textPresets }) {
    const c = this.cfg();
    let remote = null;
    let existingFileId = null;
    let libraryId = null;
    let localFile = null;

    if (c.mode === 'oauth') {
      const dirs = await this.ensureDriveFolders();
      libraryId = dirs.libraryId;
      const found = await this.findDriveFileByName('library-sync.json', libraryId);
      if (found) {
        existingFileId = found.id;
        try { remote = JSON.parse((await this.downloadDriveBuffer(found.id)).toString('utf8')); } catch { remote = null; }
      }
    } else {
      const { libraryDir } = this.ensureLocalDirs();
      localFile = path.join(libraryDir, 'library-sync.json');
      if (fs.existsSync(localFile)) {
        try { remote = JSON.parse(fs.readFileSync(localFile, 'utf8')); } catch { remote = null; }
      }
    }

    const r = remote || {};
    const mSongs = mergeById(songs || [], r.songs || []);
    const mPresets = mergeById(textPresets || [], r.textPresets || []);
    const mergedSongFolders = mergeStringLists(songFolders || [], r.songFolders || []);
    const mergedMediaFolders = mergeStringLists(mediaFolders || [], r.mediaFolders || []);
    const mergedMediaFolder = { ...(r.mediaFolder || {}), ...(mediaFolder || {}) };

    const mergedDoc = {
      format: 'lectern-library',
      version: 1,
      updatedAt: Date.now(),
      songs: mSongs.list,
      songFolders: mergedSongFolders,
      mediaFolders: mergedMediaFolders,
      mediaFolder: mergedMediaFolder,
      textPresets: mPresets.list,
    };
    const buf = Buffer.from(JSON.stringify(mergedDoc, null, 1), 'utf8');

    if (c.mode === 'oauth') {
      await this.uploadDriveFile({
        name: 'library-sync.json',
        parentId: libraryId,
        existingId: existingFileId,
        buffer: buf,
        contentType: 'application/json',
      });
    } else {
      const tmp = localFile + '.tmp';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, localFile);
    }

    this.lastSync = Date.now();
    this.lastError = null;
    return {
      songs: mSongs.list,
      songFolders: mergedSongFolders,
      mediaFolders: mergedMediaFolders,
      mediaFolder: mergedMediaFolder,
      textPresets: mPresets.list,
      addedSongs: mSongs.added,
      updatedSongs: mSongs.updated,
      addedPresets: mPresets.added,
    };
  }

  // Browse folders & supported files in Google Drive (both Folder and OAuth modes).
  async browse({ folderId = '', query = '' } = {}) {
    const c = this.cfg();
    const qStr = String(query || '').trim();

    if (c.mode === 'oauth') {
      const parent = folderId || 'root';
      let q;
      if (qStr) {
        const escaped = qStr.replace(/'/g, "\\'");
        q = `name contains '${escaped}' and trashed = false`;
      } else {
        q = `'${parent}' in parents and trashed = false`;
      }
      const res = await this.apiJSON(DRIVE_API + '/files?' + new URLSearchParams({
        q,
        fields: 'files(id,name,mimeType,size,modifiedTime,parents)',
        orderBy: 'folder,name',
        pageSize: '100',
        includeItemsFromAllDrives: 'true',
        supportsAllDrives: 'true',
      }));
      const items = (res.files || [])
        .map((f) => {
          const isDir = f.mimeType === FOLDER_MIME;
          const kind = fileKind(f.name, isDir);
          return { id: f.id, name: f.name, kind, isDir, size: Number(f.size) || 0, modifiedTime: Date.parse(f.modifiedTime) || 0 };
        })
        .filter((x) => x.isDir || x.kind !== 'other');
      return { mode: 'oauth', folderId: parent, items };
    }

    // Folder mode
    const root = this.effectiveFolderPath(c);
    if (!root) throw new Error('Google Drive folder not found. Choose a Drive folder in Sync & Setup.');
    const rootResolved = path.resolve(root);
    const dir = folderId ? path.resolve(folderId) : rootResolved;
    // Keep browsing safely inside the chosen Drive root.
    if (!dir.startsWith(rootResolved)) throw new Error('Cannot browse outside the selected Google Drive folder.');
    if (!fs.existsSync(dir)) throw new Error('Folder not found: ' + dir);

    const results = [];
    if (qStr) {
      const needle = qStr.toLowerCase();
      const walk = (cur, depth) => {
        if (depth > 4 || results.length >= 120) return;
        let entries = [];
        try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          if (ent.name.startsWith('.')) continue;
          const full = path.join(cur, ent.name);
          const isDir = ent.isDirectory();
          const kind = fileKind(ent.name, isDir);
          if (ent.name.toLowerCase().includes(needle) && (isDir || kind !== 'other')) {
            let st = null;
            try { st = fs.statSync(full); } catch { /* ignore */ }
            results.push({ id: full, name: ent.name, rel: path.relative(rootResolved, full), kind, isDir, size: st ? st.size : 0, modifiedTime: st ? Math.floor(st.mtimeMs) : 0 });
          }
          if (isDir) walk(full, depth + 1);
        }
      };
      walk(dir, 0);
    } else {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        const isDir = ent.isDirectory();
        const kind = fileKind(ent.name, isDir);
        if (!isDir && kind === 'other') continue;
        let st = null;
        try { st = fs.statSync(full); } catch { /* ignore */ }
        results.push({ id: full, name: ent.name, kind, isDir, size: st ? st.size : 0, modifiedTime: st ? Math.floor(st.mtimeMs) : 0 });
      }
      results.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    }
    const parent = dir === rootResolved ? null : path.dirname(dir);
    return { mode: 'folder', folderId: dir, rootPath: rootResolved, parentId: parent, relPath: path.relative(rootResolved, dir), items: results };
  }

  // Downloads (or locates) a browsed Drive file so Lectern's standard importers can consume it.
  async materializeFile({ id, name }) {
    const c = this.cfg();
    if (c.mode === 'oauth') {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lectern-gdrive-'));
      const safeName = sanitizeFileName(name || 'file');
      const dest = path.join(tmpDir, safeName);
      const buf = await this.downloadDriveBuffer(id);
      fs.writeFileSync(dest, buf);
      return { filePath: dest, cleanup: () => fs.rm(tmpDir, { recursive: true, force: true }, () => {}) };
    }
    if (!fs.existsSync(id)) throw new Error('File not found in Google Drive folder.');
    return { filePath: id, cleanup: () => {} };
  }
}

module.exports = { GoogleDriveManager, detectDriveFolders, collectServiceMedia, mergeById, createPkce, fileKind };
