// A Google Drive link: one file (goes on like a chosen file) or a whole folder (a list of its audio files, transcribed
// one after the other, shown as a folder and kept in the history as a folder).
//
// Everything heavy is the same as for a chosen file (app.js: transcribeCore); the server only lists and hands over the
// bytes (src/drive.js).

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

  async function getJson(path) {
    const res = await fetch(path, { headers: await headers() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) ctx.login();
      throw Object.assign(new Error(data.message || 'לא הצלחנו לקרוא את הקישור'), { quota: data.error === 'quota' });
    }
    return data;
  }

  // The file's bytes, as a File the page can prepare like one the user chose.
  async function download(f, onProgress) {
    const res = await fetch('/api/drive/file?id=' + encodeURIComponent(f.id), { headers: await headers() });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) ctx.login();
      throw Object.assign(new Error(data.message || 'לא הצלחנו להביא את הקובץ'), { quota: data.error === 'quota' });
    }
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

  async function fetchLink() {
    const link = $('driveUrl').value.trim();
    if (!link || ctx.isBusy() || running) return;
    $('driveBtn').disabled = true;
    $('workError').hidden = true;
    $('driveError').hidden = true;
    ctx.setProgress(5, 'בודק את הקישור…');
    try {
      const data = await getJson('/api/drive/list?url=' + encodeURIComponent(link));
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
          if (r.text) { item.text = r.text; item.seconds = r.seconds; item.status = r.stopped ? 'תומלל חלקית' : 'הושלם ✓'; ctx.saveFolder(snapshot()); }
          if (r.stopped) throw r.stopped;
          if (!r.text) throw new Error('לא נמצא דיבור בקובץ');
        } catch (e) {
          if (!item.text) item.status = '⚠️ ' + (e.message || 'נכשל');
          failed++;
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

  const snapshot = () => ({
    key: folder.key, name: folder.name,
    items: folder.items.filter(i => i.text).map(i => ({ name: i.file.name.replace(/\.[^.]+$/, ''), path: i.file.path || '', text: i.text, seconds: i.seconds })),
  });
}
