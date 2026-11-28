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

  $('driveBtn').onclick = fetchLink;
  $('driveUrl').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); fetchLink(); } });
  $('driveBox').hidden = false;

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
      folder = { key: link.match(/folders\/([\w-]+)/)?.[1] || link, name: data.title, truncated: data.truncated, items: data.files.map(file => ({ file, on: true, status: '' })) };
      render();
      $('driveCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) {
      $('progress').hidden = true;
      ctx.showError(e.message || 'לא הצלחנו לקרוא את הקישור');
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
    folder.items.forEach(item => {
      const li = el('li', item.text ? 'done' : '', '');
      const label = el('label', 'drive-name', '');
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = item.on; cb.disabled = running || !!item.text;
      cb.onchange = () => { item.on = cb.checked; render(); };
      const nm = el('span', '', '');
      if (item.file.path) nm.append(el('span', 'muted small', item.file.path + ' / '));
      nm.append(el('bdi', '', item.file.name.replace(/\.[^.]+$/, '')));
      label.append(cb, nm);
      const st = el('span', 'drive-status muted small', item.status || (item.file.size ? mb(item.file.size) + ' MB' : ''));
      li.append(label, st);
      if (item.text) {
        const open = el('button', 'btn btn-ghost btn-sm', 'פתיחה');
        open.onclick = () => ctx.openTranscript(item.file.name.replace(/\.[^.]+$/, ''), item.text, item.seconds);
        li.append(open);
      }
      ul.append(li);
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
          if (e.quota) { todo.slice(n + 1).forEach(i => { i.status = 'לא תומלל (נגמרו הדקות)'; }); ctx.showError(e.message); break; }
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
