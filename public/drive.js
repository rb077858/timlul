// A Google Drive link: one file (goes on like a chosen file) or a whole folder (a list of its audio files, transcribed
// one after the other, shown as a folder and kept in the history as a folder).
//
// Everything heavy is the same as for a chosen file (app.js: transcribeCore); the server only lists and hands over the
// bytes (src/drive.js) for what is shared with "anyone with the link".
//
// For what is private, a person can connect their own Google account (read-only access to their Drive, granted in
// Google's own window, needs config.driveClientId): then the browser talks to Google's Drive API directly with that
// access token, and nothing about the Drive passes through or is kept by this site.

export function initDrive(ctx) {
  const { $, el } = ctx;
  let folder = null; // { key, name, items: [{ file, on, status, text, seconds }] }
  let running = false;
  let stopRequested = false;
  const collapsed = new Set(); // folders closed in the list

  $('driveBtn').onclick = fetchLink;
  $('driveUrl').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); fetchLink(); } });
  $('driveBox').hidden = false;

  // An error where the user is looking: in the folder card when it is open, otherwise next to the button; plus a message on screen.
  function fail(text) {
    if ($('driveCard').hidden) return ctx.showError(text);
    $('driveError').textContent = text;
    $('driveError').hidden = false;
    ctx.toast(text);
    $('driveError').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  const headers = async () => ({ Authorization: 'Bearer ' + (await ctx.getToken()) });
  const mb = n => (n / 1048576).toFixed(1);


  // ----- the person's own Drive (Google sign-in in the browser; the token stays in memory)

  const API = 'https://www.googleapis.com/drive/v3/files';
  const FOLDER = 'application/vnd.google-apps.folder';
  const MEDIA = /\.(mp3|m4a|m4b|wav|ogg|oga|opus|flac|aac|wma|amr|awb|3gp|3ga|aif|aiff|caf|ac3|mka|mp4|mov|webm|mkv|avi|wmv|flv|mpeg|mpg)$/i;
  let token = null; // { value, until }

  const idOf = link => {
    try {
      const u = new URL(link);
      return u.pathname.match(/\/(?:folders|d)\/([\w-]{10,})/)?.[1] || u.searchParams.get('id') || null;
    } catch { return null; }
  };

  function loadGoogle() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.onload = resolve;
      s.onerror = () => reject(new Error('לא הצלחנו לטעון את ההתחברות של Google'));
      document.head.append(s);
    });
  }

  // Google's own window asks for read-only access to the Drive; the answer is a token that lasts about an hour.
  async function connect() {
    await loadGoogle();
    return new Promise((resolve, reject) => {
      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: ctx.clientId(),
        scope: 'https://www.googleapis.com/auth/drive.readonly',
        callback: r => {
          if (r.error || !r.access_token) return reject(new Error(r.error === 'access_denied' ? 'לא אושרה גישה ל-Drive' : 'החיבור ל-Google Drive נכשל'));
          token = { value: r.access_token, until: Date.now() + (Number(r.expires_in) || 3600) * 1000 - 60000 };
          resolve();
        },
        error_callback: () => reject(new Error('החלון של Google נסגר לפני שהסתיים החיבור')),
      });
      client.requestAccessToken();
    });
  }

  const connected = () => !!token && token.until > Date.now();

  // ----- picking files in Google's own window (scope drive.file: the site only gets what the person picks; open to everyone)

  let pickToken = null;
  const loadScript = src => new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('לא הצלחנו לטעון את חלון הבחירה של Google'));
    document.head.append(s);
  });

  async function pickFromDrive() {
    const cfg = ctx.picker();
    if (!cfg) return;
    await loadGoogle();
    if (!pickToken || pickToken.until < Date.now()) {
      pickToken = await new Promise((resolve, reject) => {
        window.google.accounts.oauth2.initTokenClient({
          client_id: cfg.clientId,
          scope: 'https://www.googleapis.com/auth/drive.file',
          callback: r => (r.error || !r.access_token
            ? reject(new Error(r.error === 'access_denied' ? 'לא אושרה גישה ל-Drive' : 'החיבור ל-Google Drive נכשל'))
            : resolve({ value: r.access_token, until: Date.now() + (Number(r.expires_in) || 3600) * 1000 - 60000 })),
          error_callback: () => reject(new Error('החלון של Google נסגר לפני שהסתיים החיבור')),
        }).requestAccessToken();
      });
    }
    if (!window.gapi?.load) await loadScript('https://apis.google.com/js/api.js');
    await new Promise(r => window.gapi.load('picker', { callback: r }));
    const g = window.google.picker;
    const docs = await new Promise(resolve => {
      const mine = new g.DocsView(g.ViewId.DOCS).setIncludeFolders(true).setSelectFolderEnabled(false).setLabel('ה-Drive שלי');
      const shared = new g.DocsView(g.ViewId.DOCS).setIncludeFolders(true).setSelectFolderEnabled(false).setOwnedByMe(false).setLabel('שותפו איתי');
      new g.PickerBuilder()
        .addView(mine).addView(shared)
        .enableFeature(g.Feature.MULTISELECT_ENABLED)
        .setOAuthToken(pickToken.value).setDeveloperKey(cfg.key)
        .setAppId(String(cfg.clientId).split('-')[0]) // the project number: what gives the site access to the picked files
        .setLocale('he')
        .setCallback(d => { if (d.action === g.Action.PICKED) resolve(d.docs || []); else if (d.action === g.Action.CANCEL) resolve(null); })
        .build().setVisible(true);
    });
    if (!docs) return;
    const files = docs.filter(d => /^(audio|video)\//.test(d.mimeType || '') || MEDIA.test(d.name || ''))
      .map(d => ({ id: d.id, name: d.name, size: Number(d.sizeBytes) || 0, path: '', direct: true, via: 'pick' }));
    if (!files.length) return fail('מבין מה שנבחר אין קובצי אודיו או וידאו');
    $('driveError').hidden = true;
    $('workError').hidden = true;
    if (files.length === 1 && !folder) {
      const file = await download(files[0], got => ctx.setProgress(5 + Math.min(90, got / 1048576), `מוריד… ${mb(got)} MB`));
      ctx.pickFile(file);
      $('fileInfo').textContent = `${file.name} · ${mb(file.size)} MB · מ-Google Drive`;
      $('progress').hidden = true;
      return;
    }
    collapsed.clear();
    folder = { key: 'pick:' + Date.now(), name: 'קבצים מה-Drive שלי', truncated: false, items: files.map(file => ({ file, on: true, status: '' })) };
    render();
    $('driveCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  $('drivePick').onclick = async () => {
    if (ctx.isBusy() || running) return;
    $('drivePick').disabled = true;
    try { await pickFromDrive(); } catch (e) { $('progress').hidden = true; fail(e.message || 'הבחירה נכשלה'); } finally { $('drivePick').disabled = false; }
  };
  $('drivePickRow').hidden = !ctx.picker();

  async function gfetch(url, tk = token) {
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + tk.value } });
    if (res.status === 401) {
      const picked = tk === pickToken;
      if (picked) pickToken = null; else token = null;
      throw Object.assign(new Error(picked ? 'החיבור ל-Drive פג. לחצו שוב על "בחירת קבצים מה-Drive שלי" ובחרו מחדש' : 'החיבור ל-Drive פג. לחצו על "חיבור ל-Google Drive שלי" שוב'), { reconnect: !picked });
    }
    if (res.status === 403 || res.status === 404) throw new Error('לחשבון ש-Google חיברה אין גישה לקישור הזה. התחברו עם החשבון שיש לו גישה');
    if (!res.ok) throw new Error('Google Drive לא ענה כמו שצריך. נסו שוב');
    return res;
  }

  // The same answer the server gives for a public link: { kind, title, files: [{ id, name, size, path, direct }] }.
  async function listDirect(link) {
    const id = idOf(link);
    if (!id) throw new Error('זה לא נראה כמו קישור לקובץ או לתיקייה ב-Google Drive');
    const meta = await (await gfetch(`${API}/${id}?fields=id,name,mimeType,size&supportsAllDrives=true`)).json();
    if (meta.mimeType !== FOLDER) {
      if (!/^(audio|video)\//.test(meta.mimeType) && !MEDIA.test(meta.name)) throw new Error('זה לא קובץ אודיו או וידאו');
      return { kind: 'file', title: meta.name, files: [{ id, name: meta.name, size: Number(meta.size) || 0, path: '', direct: true }] };
    }
    const files = [];
    let truncated = false;
    const walk = async (folderId, depth, path) => {
      let page = '';
      do {
        const q = new URLSearchParams({
          q: `'${folderId}' in parents and trashed = false`, pageSize: '200', orderBy: 'name', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
          fields: 'nextPageToken,files(id,name,mimeType,size)',
        });
        if (page) q.set('pageToken', page);
        const data = await (await gfetch(`${API}?${q}`)).json();
        const subs = [];
        for (const f of data.files || []) {
          if (f.mimeType === FOLDER) subs.push(f);
          else if (/^(audio|video)\//.test(f.mimeType) || MEDIA.test(f.name)) {
            if (files.length >= 200) { truncated = true; continue; }
            files.push({ id: f.id, name: f.name, size: Number(f.size) || 0, path, direct: true });
          }
        }
        if (depth < 4) for (const sub of subs) await walk(sub.id, depth + 1, path ? `${path}/${sub.name}` : sub.name);
        page = data.nextPageToken;
      } while (page);
    };
    await walk(id, 0, '');
    if (!files.length) throw new Error('לא נמצאו בתיקייה קובצי אודיו או וידאו');
    return { kind: 'folder', title: meta.name, files, truncated };
  }

  // Offered when the server could not open the link (it is not shared with everyone).
  function offerConnect(text) {
    if (!ctx.clientId()) return false;
    $('driveConnectText').textContent = text;
    $('driveConnectRow').hidden = false;
    $('driveConnectRow').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return true;
  }

  $('driveConnect').onclick = async () => {
    $('driveConnect').disabled = true;
    try {
      await connect();
      $('driveConnectRow').hidden = true;
      if ($('driveUrl').value.trim()) await fetchLink(true);
      else ctx.toast('מחובר. אפשר להמשיך לתמלל את הנותרים');
    } catch (e) {
      fail(e.message);
    } finally {
      $('driveConnect').disabled = false;
    }
  };

  async function getJson(path) {
    const res = await fetch(path, { headers: await headers() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) ctx.login();
      throw Object.assign(new Error(data.message || 'לא הצלחנו לקרוא את הקישור'), { quota: data.error === 'quota', status: res.status });
    }
    return data;
  }

  // The file's bytes, as a File the page can prepare like one the user chose.
  async function download(f, onProgress) {
    if (f.direct) {
      const tk = f.via === 'pick' ? pickToken : token;
      if (!tk || tk.until < Date.now()) throw Object.assign(new Error('החיבור ל-Drive פג. ' + (f.via === 'pick' ? 'לחצו שוב על "בחירת קבצים מה-Drive שלי" ובחרו מחדש' : 'לחצו על "חיבור ל-Google Drive שלי" שוב')), { reconnect: f.via !== 'pick' });
      return readFile(await gfetch(`${API}/${encodeURIComponent(f.id)}?alt=media&supportsAllDrives=true`, tk), f, onProgress);
    }
    const res = await fetch('/api/drive/file?id=' + encodeURIComponent(f.id), { headers: await headers() });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) ctx.login();
      throw Object.assign(new Error(data.message || 'לא הצלחנו להביא את הקובץ'), { quota: data.error === 'quota' });
    }
    return readFile(res, f, onProgress);
  }

  async function readFile(res, f, onProgress) {
    const parts = [];
    let got = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.byteLength;
      onProgress(got);
    }
    let name = f.name;
    try { name = decodeURIComponent(res.headers.get('x-title') || '') || f.name; } catch { /* keep f.name */ }
    return new File(parts, name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'audio', { type: res.headers.get('content-type') || '' });
  }

  async function fetchLink(retry) {
    const link = $('driveUrl').value.trim();
    if (!link || ctx.isBusy() || running) return;
    $('driveConnectRow').hidden = true;
    $('driveBtn').disabled = true;
    $('workError').hidden = true;
    $('driveError').hidden = true;
    ctx.setProgress(5, 'בודק את הקישור…');
    try {
      let data;
      if (connected()) data = await listDirect(link); // already connected: the person's own access covers public and private
      else {
        try { data = await getJson('/api/drive/list?url=' + encodeURIComponent(link)); } catch (e) {
          if (e.status === 422 && offerConnect('הקישור לא נפתח כי הוא לא משותף לכולם. אם יש לכם גישה אליו, אפשר לחבר את ה-Google Drive שלכם (קריאה בלבד).')) {
            $('progress').hidden = true;
            return;
          }
          throw e;
        }
      }
      if (data.kind === 'file') {
        const f = data.files[0];
        const file = await download(f, got => ctx.setProgress(5 + Math.min(90, got / 1048576), `מוריד… ${mb(got)} MB`));
        ctx.pickFile(file);
        $('fileInfo').textContent = `${file.name} · ${mb(file.size)} MB · מ-Google Drive`;
        $('progress').hidden = true;
        $('driveUrl').value = '';
        return;
      }
      $('progress').hidden = true;
      $('driveUrl').value = '';
      collapsed.clear();
      folder = { key: link.match(/folders\/([\w-]+)/)?.[1] || link, name: data.title, truncated: data.truncated, items: data.files.map(file => ({ file, on: true, status: '' })) };
      render();
      $('driveCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) {
      $('progress').hidden = true;
      fail(e.message || 'לא הצלחנו לקרוא את הקישור');
    } finally {
      $('driveBtn').disabled = false;
    }
  }

  function render() {
    $('driveCard').hidden = !folder;
    if (!folder) return;
    const chosen = folder.items.filter(i => i.on);
    const done = folder.items.filter(i => i.text).length;
    $('driveTitle').textContent = '📁 ' + folder.name;
    $('driveMeta').textContent = `${folder.items.length} קבצי שמע` + (folder.truncated ? ' (הוצגו הראשונים)' : '') + (done ? ` · ${done} תומללו` : '');
    const ul = $('driveList');
    ul.textContent = '';
    const row = item => {
      const li = el('li', item.text ? 'done' : '', '');
      const label = el('label', 'drive-name', '');
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = item.on; cb.disabled = running || !!item.text;
      cb.onchange = () => { item.on = cb.checked; render(); };
      label.append(cb, el('bdi', '', item.file.name.replace(/\.[^.]+$/, '')));
      const st = el('span', 'drive-status muted small', item.status || (item.file.size ? mb(item.file.size) + ' MB' : ''));
      li.append(label, st);
      if (item.text) {
        const open = el('button', 'btn btn-ghost btn-sm', 'פתיחה');
        open.onclick = () => ctx.openTranscript(item.file.name.replace(/\.[^.]+$/, ''), item.text, item.seconds);
        li.append(open);
      }
      return li;
    };
    // Sub-folders: a line per folder (every level) with a box that picks or clears everything inside it.
    const paths = new Set();
    for (const it of folder.items) {
      const parts = (it.file.path || '').split('/').filter(Boolean);
      parts.forEach((_, k) => paths.add(parts.slice(0, k + 1).join('/')));
    }
    const inside = p => folder.items.filter(i => (i.file.path || '') === p || (i.file.path || '').startsWith(p + '/'));
    const direct = p => folder.items.filter(i => (i.file.path || '') === p);
    direct('').forEach(it => ul.append(row(it)));
    [...paths].sort((a, b) => a.localeCompare(b, 'he')).forEach(p => {
      const all = inside(p);
      const open = all.filter(i => !i.text);
      const depth = p.split('/').length - 1;
      const head = el('li', 'drive-group', '');
      head.style.paddingInlineStart = depth * 18 + 'px';
      const label = el('label', 'drive-name', '');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = open.length > 0 && open.every(i => i.on);
      cb.indeterminate = !cb.checked && open.some(i => i.on);
      cb.disabled = running || !open.length;
      cb.onchange = () => { open.forEach(i => { i.on = cb.checked; }); render(); };
      label.append(cb, el('span', '', '📂 ' + p.split('/').pop()));
      const fold = el('button', 'btn btn-ghost btn-sm', collapsed.has(p) ? '▸' : '▾');
      fold.setAttribute('aria-label', collapsed.has(p) ? 'הצגה' : 'הסתרה');
      fold.onclick = () => { collapsed.has(p) ? collapsed.delete(p) : collapsed.add(p); render(); };
      head.append(label, el('span', 'drive-status muted small', `${all.length} קבצים`), fold);
      ul.append(head);
      if (!collapsed.has(p)) direct(p).forEach(it => { const r = row(it); r.style.paddingInlineStart = (depth + 1) * 18 + 'px'; ul.append(r); });
    });
    const start = $('driveStart');
    start.disabled = running || !chosen.some(i => !i.text);
    start.textContent = running ? 'מתמלל…' : done ? `תמלול ${chosen.filter(i => !i.text).length} הנותרים` : `תמלול ${chosen.length} קבצים`;
    $('driveStop').hidden = !running;
    $('driveAll').hidden = !done;
    $('driveToggle').hidden = running || done === folder.items.length;
    $('driveToggle').textContent = chosen.length === folder.items.length ? 'ביטול הבחירה' : 'בחירת הכול';
  }

  $('driveToggle').onclick = () => {
    const all = folder.items.filter(i => !i.text).every(i => i.on);
    folder.items.forEach(i => { if (!i.text) i.on = !all; });
    render();
  };
  $('driveClose').onclick = () => { if (!running) { folder = null; render(); } };
  $('driveStop').onclick = () => { stopRequested = true; $('driveStop').disabled = true; $('driveStop').textContent = 'עוצר אחרי הקובץ הנוכחי…'; };
  $('driveAll').onclick = () => ctx.exportFolder(folder.name, folder.items.filter(i => i.text).map(i => ({ name: i.file.name.replace(/\.[^.]+$/, ''), text: i.text, seconds: i.seconds })));

  $('driveStart').onclick = async () => {
    if (!folder || running || ctx.isBusy()) return;
    const todo = folder.items.filter(i => i.on && !i.text);
    if (!todo.length) return;
    running = true;
    stopRequested = false;
    ctx.setBusy(true);
    $('workError').hidden = true;
    $('driveError').hidden = true;
    $('resultCard').hidden = true;
    render();
    const wake = await ctx.keepAwake();
    let failed = 0;
    try {
      for (let n = 0; n < todo.length; n++) {
        const item = todo[n];
        if (stopRequested) { todo.slice(n).forEach(i => { i.status = 'לא תומלל (נעצר)'; }); break; }
        const overall = (pct, text) => {
          ctx.setProgress(((n + pct / 100) / todo.length) * 100, `קובץ ${n + 1} מתוך ${todo.length}: ${text}`);
          item.status = text; patchStatus(item);
        };
        try {
          const file = await download(item.file, got => overall(1, `מוריד… ${mb(got)} MB`));
          const r = await ctx.transcribeCore(file, overall);
          if (r.text) {
            item.text = r.text; item.seconds = r.seconds; item.status = r.stopped ? 'תומלל חלקית' : 'הושלם ✓';
            await saveToLibrary(item).catch(e => ctx.toast('לא נשמר בספרייה: ' + e.message));
          }
          if (r.stopped) throw r.stopped;
          if (!r.text) throw new Error('לא נמצא דיבור בקובץ');
        } catch (e) {
          if (!item.text) item.status = '⚠️ ' + (e.message || 'נכשל');
          failed++;
          if (e.reconnect) { todo.slice(n + 1).forEach(i => { i.status = 'לא תומלל (החיבור פג)'; }); offerConnect('החיבור ל-Drive פג. חברו שוב כדי להמשיך (מה שכבר תומלל נשמר).'); fail(e.message); break; }
          if (e.quota) { todo.slice(n + 1).forEach(i => { i.status = 'לא תומלל (נגמרו הדקות)'; }); fail(e.message); break; }
        }
        render();
      }
    } finally {
      running = false;
      ctx.setBusy(false);
      try { await wake?.release(); } catch { /* ignore */ }
      render();
      ctx.refreshMe();
    }
    const done = folder.items.filter(i => i.text).length;
    ctx.setProgress(100, `הסתיים: ${done} מתוך ${folder.items.length} קבצים תומללו${failed ? ` (${failed} לא הצליחו, אפשר לנסות שוב)` : ''}`);
    ctx.toast(failed ? 'חלק מהקבצים לא תומללו' : 'כל הקבצים תומללו ✓');
  };

  function patchStatus(item) {
    const i = folder.items.indexOf(item);
    const span = $('driveList').children[i]?.querySelector('.drive-status');
    if (span) span.textContent = item.status;
  }

  // The Drive folder (and its sub-folders) becomes a folder in the library; each transcript is saved there as it is done.
  async function saveToLibrary(item) {
    if (!folder.libId) { folder.libId = await ctx.ensureFolder(folder.name); folder.libPaths = new Map(); }
    let parent = folder.libId;
    const parts = (item.file.path || '').split('/').filter(Boolean);
    for (let k = 0; k < parts.length; k++) {
      const key = parts.slice(0, k + 1).join('/');
      if (!folder.libPaths.has(key)) folder.libPaths.set(key, await ctx.ensureFolder(parts[k], parent));
      parent = folder.libPaths.get(key);
    }
    await ctx.saveItem(item.file.name.replace(/\.[^.]+$/, ''), item.text, item.seconds, parent);
  }
}
