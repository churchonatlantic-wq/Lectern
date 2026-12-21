/* Google Drive modal: Cloud Services (save/open with media sync), Browse Drive (locate & import
   videos, images, PowerPoints, songs, or services), and Sync & Setup (Google Drive for Desktop
   folder auto-detection + Direct Google OAuth sign-in). */
(function () {
  const C = window.LecternControl;
  const R = window.LecternRender;
  const esc = R.esc;

  function fmtDate(ms) {
    if (!ms) return '';
    try {
      return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch { return ''; }
  }
  function fmtSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function open(initialTab) {
    const st = C.st;
    const gd = (st && st.gdrive) || { mode: 'folder', connected: false, detectedFolders: [], lecternFolder: 'Lectern', autoSyncLibrary: true };
    let tab = initialTab || (gd.connected ? 'services' : 'setup');
    let browseStack = [{ id: '', label: 'Google Drive' }];
    let browseQuery = '';
    let searchTimer = null;

    C.openDialog({
      title: 'Google Drive',
      wide: true,
      body:
        '<div class="gd-head">' +
        '<div class="gd-tabs" role="tablist">' +
        '<button type="button" role="tab" data-gdtab="services">Cloud Services</button>' +
        '<button type="button" role="tab" data-gdtab="browse">Browse Drive</button>' +
        '<button type="button" role="tab" data-gdtab="setup">Sync &amp; Setup</button>' +
        '</div>' +
        '<span class="gd-status" id="gdStatus"></span>' +
        '</div>' +
        '<div id="gdBody" class="gd-body"></div>',
      buttons: [{ label: 'Close', cls: 'ghost' }],
      onOpen: (body) => {
        const host = body.querySelector('#gdBody');
        const statusEl = body.querySelector('#gdStatus');

        const curGd = () => (C.st && C.st.gdrive) || gd;

        function updateHeader() {
          const g = curGd();
          body.querySelectorAll('[data-gdtab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.gdtab === tab)));
          statusEl.innerHTML = g.connected
            ? '<span class="pill ok">Connected</span> <span class="gd-status-lbl" title="' + esc(g.label) + '">' + esc(g.label) + '</span>'
            : '<span class="pill off">Not connected</span> <span class="gd-status-lbl">Choose a Drive folder or sign in</span>';
        }

        function renderNotConnected(msg) {
          host.innerHTML =
            '<div class="gd-card gd-empty-card">' +
            '<div class="gd-card-title">Connect Google Drive</div>' +
            '<p class="hint">' + esc(msg) + '</p>' +
            '<div class="row"><button class="btn primary" id="gdGoSetup">Set up Google Drive</button></div>' +
            '</div>';
          host.querySelector('#gdGoSetup').addEventListener('click', () => { tab = 'setup'; renderTab(); });
        }

        // ---------- Tab 1: Cloud Services ----------
        async function renderServices() {
          const g = curGd();
          if (!g.connected) {
            renderNotConnected('Connect a Google Drive folder (via Google Drive for Desktop) or sign in directly to save and open services between home and church without a jump drive.');
            return;
          }
          const svcName = (C.st && C.st.service && C.st.service.name) || 'Sunday Worship';
          const curDrive = C.st && C.st.driveService;
          host.innerHTML =
            '<div class="gd-card">' +
            '<div class="gd-card-head"><b>Save current service to Google Drive</b>' +
            (curDrive ? '<span class="hint">Linked to ' + esc(curDrive.name) + '</span>' : '<span class="hint">Referenced images, videos &amp; slides sync automatically</span>') + '</div>' +
            '<div class="row">' +
            '<input id="gdSvcName" value="' + esc(svcName) + '" placeholder="Service name (e.g. Sunday Dec 21)">' +
            '<button class="btn primary" id="gdSaveBtn">Save to Drive</button>' +
            '<button class="btn ghost" id="gdNewSvcBtn" title="Start a fresh blank service">New service</button>' +
            '</div>' +
            '<div id="gdConflict" class="gd-conflict" hidden></div>' +
            '</div>' +
            '<div class="gd-list-head"><span class="lbl">Saved services in ' + esc(g.lecternFolder || 'Lectern') + '/Services</span>' +
            '<div class="row"><button class="btn small ghost" id="gdSyncQuick">↻ Sync Songs &amp; Presets</button><button class="btn small ghost" id="gdRefreshSvc">Refresh</button></div></div>' +
            '<div id="gdSvcList" class="gd-list"><div class="empty">Loading services from Google Drive…</div></div>';

          const saveBtn = host.querySelector('#gdSaveBtn');
          const nameInput = host.querySelector('#gdSvcName');
          const conflictBox = host.querySelector('#gdConflict');

          async function doSave({ force = false, saveAsNew = false } = {}) {
            const name = nameInput.value.trim() || 'Service';
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving…';
            conflictBox.hidden = true;
            try {
              const r = await C.act('gdrive/saveService', { name, force, saveAsNew });
              if (!r) return;
              if (r.conflict) {
                conflictBox.hidden = false;
                conflictBox.innerHTML =
                  '<div><b>Newer version found on Google Drive</b> (' + esc(fmtDate(r.remoteModifiedTime)) + '). Overwrite it, or save under a new name?</div>' +
                  '<div class="row"><button class="btn small danger" id="gdForceSave">Overwrite Drive copy</button>' +
                  '<button class="btn small primary" id="gdCopySave">Save as copy</button></div>';
                conflictBox.querySelector('#gdForceSave').addEventListener('click', () => doSave({ force: true }));
                conflictBox.querySelector('#gdCopySave').addEventListener('click', () => {
                  nameInput.value = name + ' (' + new Date().toLocaleDateString([], { month: 'short', day: 'numeric' }) + ')';
                  doSave({ saveAsNew: true });
                });
                return;
              }
              const extra = r.uploadedMedia && r.uploadedMedia.length ? ' · synced ' + r.uploadedMedia.length + ' media file' + (r.uploadedMedia.length === 1 ? '' : 's') : '';
              C.toast('Saved “' + r.name + '” to Google Drive' + extra);
              loadList();
            } finally {
              saveBtn.disabled = false;
              saveBtn.textContent = 'Save to Drive';
            }
          }

          saveBtn.addEventListener('click', () => doSave());
          nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSave(); });
          host.querySelector('#gdNewSvcBtn').addEventListener('click', async () => {
            const ok = await C.act('service/new');
            if (ok) { nameInput.value = 'New Service'; nameInput.focus(); nameInput.select(); C.toast('Started a new blank service'); }
          });
          host.querySelector('#gdSyncQuick').addEventListener('click', async (e) => {
            const b = e.currentTarget;
            b.disabled = true; b.textContent = 'Syncing…';
            try {
              const r = await C.act('gdrive/syncLibrary');
              if (r) C.toast('Library synced · ' + r.totalSongs + ' songs (' + r.addedSongs + ' added, ' + r.updatedSongs + ' updated), ' + r.totalPresets + ' presets');
            } finally { b.disabled = false; b.textContent = '↻ Sync Songs & Presets'; }
          });

          async function loadList() {
            const box = host.querySelector('#gdSvcList');
            if (!box) return;
            const list = await C.act('gdrive/listServices');
            if (!list) { box.innerHTML = '<div class="empty">Could not read Google Drive services.</div>'; return; }
            if (!list.length) {
              box.innerHTML = '<div class="empty">No services saved in Google Drive yet. Save your current service above to access it from any computer.</div>';
              return;
            }
            const curId = C.st && C.st.driveService && C.st.driveService.id;
            box.innerHTML = list.map((s) =>
              '<div class="gd-item' + (s.id === curId ? ' active' : '') + '">' +
              '<span class="gd-badge svc">SVC</span>' +
              '<div class="gd-item-info"><div class="gd-item-name">' + esc(s.name.replace(/\.lectern$/i, '')) + (s.id === curId ? ' <span class="pill ok">Open</span>' : '') + '</div>' +
              '<div class="gd-item-meta">' + esc(fmtDate(s.modifiedTime)) + (s.size ? ' · ' + esc(fmtSize(s.size)) : '') + '</div></div>' +
              '<button class="btn small primary" data-gdopen="' + esc(s.id) + '">Open</button>' +
              '</div>').join('');
          }

          host.querySelector('#gdRefreshSvc').addEventListener('click', loadList);
          host.querySelector('#gdSvcList').addEventListener('click', async (e) => {
            const btn = e.target.closest('[data-gdopen]');
            if (!btn) return;
            btn.disabled = true; btn.textContent = 'Opening…';
            try {
              const r = await C.act('gdrive/openService', { id: btn.dataset.gdopen });
              if (!r) return;
              const dl = r.downloadedMedia && r.downloadedMedia.length ? ' · downloaded ' + r.downloadedMedia.length + ' media file' + (r.downloadedMedia.length === 1 ? '' : 's') : '';
              const miss = r.missingMedia && r.missingMedia.length ? ' (' + r.missingMedia.length + ' missing)' : '';
              C.toast('Opened “' + r.name.replace(/\.lectern$/i, '') + '”' + dl + miss, !!(r.missingMedia && r.missingMedia.length));
              C.closeDialog();
            } finally {
              if (btn.isConnected) { btn.disabled = false; btn.textContent = 'Open'; }
            }
          });
          loadList();
        }

        // ---------- Tab 2: Browse Drive ----------
        async function renderBrowse() {
          const g = curGd();
          if (!g.connected) {
            renderNotConnected('Connect Google Drive first to browse your folders and import videos, images, PowerPoints, songs, or services directly.');
            return;
          }
          host.innerHTML =
            '<div class="row">' +
            '<button class="btn small ghost" id="gdUp" title="Go up one folder">↑ Up</button>' +
            '<div class="gd-path" id="gdPath"></div>' +
            '<input id="gdSearch" value="' + esc(browseQuery) + '" placeholder="Search files in Drive…" style="max-width:240px">' +
            '</div>' +
            '<div id="gdFiles" class="gd-list"><div class="empty">Loading Google Drive…</div></div>';

          const pathEl = host.querySelector('#gdPath');
          const upBtn = host.querySelector('#gdUp');
          const searchInput = host.querySelector('#gdSearch');
          const listEl = host.querySelector('#gdFiles');

          async function loadDir() {
            const cur = browseStack[browseStack.length - 1];
            upBtn.disabled = browseStack.length <= 1 && !browseQuery;
            pathEl.textContent = browseQuery ? 'Search: “' + browseQuery + '”' : browseStack.map((x) => x.label).join(' / ');
            listEl.innerHTML = '<div class="empty">Loading…</div>';
            const res = await C.act('gdrive/browse', { folderId: cur.id, query: browseQuery });
            if (!res) { listEl.innerHTML = '<div class="empty">Could not read folder.</div>'; return; }
            if (!res.items.length) {
              listEl.innerHTML = '<div class="empty">' + (browseQuery ? 'No matching files found.' : 'No folders or Lectern-compatible files here.') + '</div>';
              return;
            }
            const BADGE = { folder: ['DIR', 'dir'], video: ['VID', 'vid'], image: ['IMG', 'img'], pptx: ['PPT', 'ppt'], song: ['TXT', 'txt'], service: ['SVC', 'svc'] };
            listEl.innerHTML = res.items.map((item) => {
              const [tag, cls] = BADGE[item.kind] || ['FILE', ''];
              let actions = '';
              if (item.isDir) {
                actions = '<button class="btn small ghost" data-gddir="' + esc(item.id) + '" data-gdname="' + esc(item.name) + '">Open →</button>';
              } else if (item.kind === 'service') {
                actions = '<button class="btn small primary" data-gdimp="service" data-gdid="' + esc(item.id) + '" data-gdname="' + esc(item.name) + '">Open service</button>';
              } else if (item.kind === 'image' || item.kind === 'video') {
                actions =
                  '<button class="btn small ghost" data-gdimp="' + item.kind + '" data-gdid="' + esc(item.id) + '" data-gdname="' + esc(item.name) + '">Import media</button>' +
                  '<button class="btn small primary" data-gdimp="' + item.kind + '" data-gdadd="1" data-gdid="' + esc(item.id) + '" data-gdname="' + esc(item.name) + '">+ Service</button>';
              } else if (item.kind === 'pptx') {
                actions =
                  '<button class="btn small ghost" data-gdimp="pptx" data-gdppt="pictures" data-gdid="' + esc(item.id) + '" data-gdname="' + esc(item.name) + '">As pictures</button>' +
                  '<button class="btn small primary" data-gdimp="pptx" data-gdppt="text" data-gdid="' + esc(item.id) + '" data-gdname="' + esc(item.name) + '">As text slides</button>';
              } else if (item.kind === 'song') {
                actions = '<button class="btn small primary" data-gdimp="song" data-gdid="' + esc(item.id) + '" data-gdname="' + esc(item.name) + '">Import song</button>';
              }
              return '<div class="gd-item' + (item.isDir ? ' is-dir' : '') + '" ' + (item.isDir ? 'data-gddir="' + esc(item.id) + '" data-gdname="' + esc(item.name) + '"' : '') + '>' +
                '<span class="gd-badge ' + cls + '">' + tag + '</span>' +
                '<div class="gd-item-info"><div class="gd-item-name">' + esc(item.name) + '</div>' +
                '<div class="gd-item-meta">' + (item.rel ? esc(item.rel) + ' · ' : '') + esc(fmtDate(item.modifiedTime)) + (item.size ? ' · ' + esc(fmtSize(item.size)) : '') + '</div></div>' +
                '<div class="gd-actions">' + actions + '</div></div>';
            }).join('');
          }

          upBtn.addEventListener('click', () => {
            if (browseQuery) { browseQuery = ''; searchInput.value = ''; loadDir(); return; }
            if (browseStack.length > 1) { browseStack.pop(); loadDir(); }
          });
          searchInput.addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => { browseQuery = searchInput.value.trim(); loadDir(); }, 280);
          });
          listEl.addEventListener('click', async (e) => {
            const imp = e.target.closest('[data-gdimp]');
            if (imp) {
              e.stopPropagation();
              const kind = imp.dataset.gdimp;
              const origLabel = imp.textContent;
              imp.disabled = true; imp.textContent = 'Importing…';
              try {
                const mediaFolderSel = document.getElementById('mediaFolderSel');
                const folder = mediaFolderSel && mediaFolderSel.value && mediaFolderSel.value !== '*' ? mediaFolderSel.value : undefined;
                const r = await C.act('gdrive/importFile', {
                  id: imp.dataset.gdid,
                  name: imp.dataset.gdname,
                  kind,
                  folder,
                  addToService: !!imp.dataset.gdadd,
                  pptxMode: imp.dataset.gdppt || 'text',
                  after: C.sel || undefined,
                });
                if (!r) return;
                if (kind === 'service') { C.toast('Opened service from Google Drive'); C.closeDialog(); }
                else if (kind === 'pptx') { C.toast('Imported ' + r.slides + ' PowerPoint slide' + (r.slides === 1 ? '' : 's')); }
                else if (kind === 'song') { C.toast('Imported song into library'); }
                else if (imp.dataset.gdadd) { C.toast('Imported “' + r.media + '” and added to service'); }
                else { C.toast('Imported “' + r.media + '” into Media library'); }
              } finally {
                if (imp.isConnected) { imp.disabled = false; imp.textContent = origLabel; }
              }
              return;
            }
            const dir = e.target.closest('[data-gddir]');
            if (dir) {
              browseQuery = '';
              searchInput.value = '';
              browseStack.push({ id: dir.dataset.gddir, label: dir.dataset.gdname });
              loadDir();
            }
          });
          loadDir();
        }

        // ---------- Tab 3: Sync & Setup ----------
        function renderSetup() {
          const g = curGd();
          const s = (C.st && C.st.settings && C.st.settings.gdrive) || {};
          const mode = g.mode || 'folder';
          const detected = g.detectedFolders || [];
          host.innerHTML =
            '<div class="gd-card">' +
            '<div class="gd-card-head"><b>Connection mode</b><span class="hint">Choose how Lectern connects to Google Drive on this computer</span></div>' +
            '<div class="gd-modes">' +
            '<label class="gd-mode' + (mode === 'folder' ? ' on' : '') + '"><input type="radio" name="gdMode" value="folder"' + (mode === 'folder' ? ' checked' : '') + '><div><b>Google Drive for Desktop (Folder Sync)</b><small>Zero API setup. Auto-detects My Drive &amp; Shared Drives and works offline on Sundays.</small></div></label>' +
            '<label class="gd-mode' + (mode === 'oauth' ? ' on' : '') + '"><input type="radio" name="gdMode" value="oauth"' + (mode === 'oauth' ? ' checked' : '') + '><div><b>Direct Google Sign-in (Cloud API)</b><small>Works on any laptop without installing Google Drive for Desktop. Uses a free Google OAuth Client ID.</small></div></label>' +
            '</div>' +
            '</div>' +

            (mode === 'folder'
              ? '<div class="gd-card">' +
                '<div class="gd-card-head"><b>Google Drive folder</b><span class="hint">Lectern stores Services, Media, and Library inside this folder</span></div>' +
                (detected.length
                  ? '<div class="field"><span>Detected Google Drive folders</span><div class="row" style="flex-wrap:wrap">' +
                    detected.map((d) => '<button type="button" class="btn small' + (d.path === g.folderPath ? ' primary' : ' ghost') + '" data-gdpick="' + esc(d.path) + '">' + esc(d.label) + '</button>').join('') +
                    '</div></div>'
                  : '<p class="hint">Google Drive for Desktop was not auto-detected on this computer. Install Google Drive for Desktop, choose any synced folder manually below, or switch to Direct Google Sign-in.</p>') +
                '<div class="fields">' +
                '<label class="field"><span>Drive root folder</span><div class="row"><input id="gdFolderPath" value="' + esc(g.folderPath || '') + '" placeholder="e.g. G:\\My Drive"><button type="button" class="btn small" id="gdBrowseFolder">Choose…</button></div></label>' +
                '<label class="field"><span>Lectern subfolder name</span><input id="gdSubfolder" value="' + esc(g.lecternFolder || 'Lectern') + '" placeholder="Lectern"></label>' +
                '</div>' +
                '<div class="row"><button type="button" class="btn primary small" id="gdSaveFolderCfg">Save folder settings</button></div>' +
                '</div>'
              : '<div class="gd-card">' +
                '<div class="gd-card-head"><b>Direct Google Drive sign-in</b>' +
                (g.connected ? '<span class="pill ok">' + esc(g.accountEmail || 'Signed in') + '</span>' : '<span class="pill off">Not signed in</span>') + '</div>' +
                '<div class="fields">' +
                '<label class="field"><span>Google OAuth Client ID</span><input id="gdClientId" value="' + esc(s.clientId || '') + '" placeholder="123456-abc.apps.googleusercontent.com"></label>' +
                '<label class="field"><span>Client Secret</span><input id="gdClientSecret" type="password" autocomplete="off" placeholder="' + (s.hasClientSecret ? 'Saved (enter new to replace)' : 'GOCSPX-…') + '"></label>' +
                '<label class="field"><span>Lectern subfolder name</span><input id="gdSubfolder" value="' + esc(g.lecternFolder || 'Lectern') + '" placeholder="Lectern"></label>' +
                '</div>' +
                '<div class="row">' +
                '<button type="button" class="btn primary" id="gdSignIn">' + (g.connected ? 'Reconnect Google account' : 'Sign in with Google') + '</button>' +
                (g.connected ? '<button type="button" class="btn danger small" id="gdSignOut">Sign out</button>' : '') +
                '<button type="button" class="btn ghost small" id="gdSaveOAuthCfg">Save credentials</button>' +
                '</div>' +
                '<details class="gd-guide"><summary>How to create a free Google OAuth Client ID (one-time, ~5 min)</summary>' +
                '<ol>' +
                '<li>Open <a href="#" id="gdConsoleLink">Google Cloud Console</a> and create or pick a project (free).</li>' +
                '<li>Go to <b>APIs &amp; Services → Library</b> and enable the <b>Google Drive API</b>.</li>' +
                '<li>Under <b>OAuth consent screen</b>, choose External (or Internal), add your email under Test Users.</li>' +
                '<li>Go to <b>Credentials → + Create Credentials → OAuth client ID → Desktop app</b>, then paste the Client ID and Client Secret above.</li>' +
                '</ol></details>' +
                '</div>') +

            '<div class="gd-card">' +
            '<div class="gd-card-head"><b>Library &amp; preset sync</b><span class="hint">Safely merges Songs, Folders, and Text Presets across computers</span></div>' +
            '<div class="row" style="justify-content:space-between;flex-wrap:wrap">' +
            '<label class="check"><input type="checkbox" id="gdAutoSync"' + (g.autoSyncLibrary !== false ? ' checked' : '') + '> Auto-sync songs &amp; presets when saving or opening Drive services</label>' +
            '<button type="button" class="btn small primary" id="gdSyncNow"' + (g.connected ? '' : ' disabled') + '>↻ Sync Songs &amp; Presets Now</button>' +
            '</div>' +
            '</div>';

          host.querySelectorAll('input[name="gdMode"]').forEach((r) => r.addEventListener('change', async () => {
            await C.act('gdrive/configure', { mode: r.value });
            browseStack = [{ id: '', label: 'Google Drive' }];
            setTimeout(() => { updateHeader(); renderSetup(); }, 60);
          }));

          host.querySelector('#gdAutoSync').addEventListener('change', (e) => {
            C.act('gdrive/configure', { autoSyncLibrary: e.target.checked });
          });

          host.querySelector('#gdSyncNow').addEventListener('click', async (e) => {
            const b = e.currentTarget;
            b.disabled = true; b.textContent = 'Syncing…';
            try {
              const r = await C.act('gdrive/syncLibrary');
              if (r) C.toast('Synced! ' + r.totalSongs + ' songs (' + r.addedSongs + ' added, ' + r.updatedSongs + ' updated) · ' + r.totalPresets + ' presets');
            } finally { b.disabled = false; b.textContent = '↻ Sync Songs & Presets Now'; }
          });

          if (mode === 'folder') {
            host.querySelectorAll('[data-gdpick]').forEach((b) => b.addEventListener('click', async () => {
              await C.act('gdrive/configure', { mode: 'folder', folderPath: b.dataset.gdpick, lecternFolder: host.querySelector('#gdSubfolder').value });
              C.toast('Google Drive folder connected');
              setTimeout(() => { updateHeader(); renderSetup(); }, 60);
            }));
            host.querySelector('#gdBrowseFolder').addEventListener('click', async () => {
              const r = await C.act('gdrive/pickFolder');
              if (r) { C.toast('Google Drive folder selected'); setTimeout(() => { updateHeader(); renderSetup(); }, 60); }
            });
            host.querySelector('#gdSaveFolderCfg').addEventListener('click', async () => {
              await C.act('gdrive/configure', {
                mode: 'folder',
                folderPath: host.querySelector('#gdFolderPath').value,
                lecternFolder: host.querySelector('#gdSubfolder').value,
              });
              C.toast('Google Drive settings saved');
              setTimeout(() => { updateHeader(); renderSetup(); }, 60);
            });
          } else {
            const saveCreds = () => C.act('gdrive/configure', {
              mode: 'oauth',
              clientId: host.querySelector('#gdClientId').value,
              clientSecret: host.querySelector('#gdClientSecret').value,
              lecternFolder: host.querySelector('#gdSubfolder').value,
            });
            host.querySelector('#gdSaveOAuthCfg').addEventListener('click', async () => {
              await saveCreds();
              C.toast('Google OAuth settings saved');
              setTimeout(() => { updateHeader(); renderSetup(); }, 60);
            });
            host.querySelector('#gdSignIn').addEventListener('click', async (e) => {
              const b = e.currentTarget;
              b.disabled = true; b.textContent = 'Waiting for browser…';
              try {
                await saveCreds();
                const r = await C.act('gdrive/signin');
                if (r) {
                  C.toast('Connected to Google Drive' + (r.email ? ' (' + r.email + ')' : ''));
                  setTimeout(() => { updateHeader(); renderSetup(); }, 80);
                }
              } finally {
                if (b.isConnected) { b.disabled = false; b.textContent = 'Sign in with Google'; }
              }
            });
            const so = host.querySelector('#gdSignOut');
            if (so) so.addEventListener('click', async () => {
              await C.act('gdrive/signout');
              C.toast('Signed out of Google Drive');
              setTimeout(() => { updateHeader(); renderSetup(); }, 60);
            });
            const lnk = host.querySelector('#gdConsoleLink');
            if (lnk) lnk.addEventListener('click', (e) => { e.preventDefault(); C.act('app/openExternal', { url: 'https://console.cloud.google.com/apis/credentials' }); });
          }
        }

        function renderTab() {
          updateHeader();
          if (tab === 'services') renderServices();
          else if (tab === 'browse') renderBrowse();
          else renderSetup();
        }

        body.querySelectorAll('[data-gdtab]').forEach((b) => b.addEventListener('click', () => {
          tab = b.dataset.gdtab;
          renderTab();
        }));
        renderTab();
      },
    });
  }

  window.LecternDrive = { open };
})();
