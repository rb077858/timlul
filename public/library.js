// "הספרייה שלי": the transcripts kept in the account, in folders the user makes. The same on every device the user signs in
// from. (Server: src/library.js.) Transcripts are saved here automatically when they are done.

export function initLibrary(ctx) {
  const { $, el } = ctx;
  let folders = [];
  let items = [];
  let shares = [];                                   // my folders -> who they are shared with: [{ folder, email }]
  let shared = { roots: [], folders: [], items: [] }; // what others shared with me (read-only)
  let cur = null;       // the folder being looked at (null = the top)
  let loaded = false;
  const OLD_KEY = 'timlul:history'; // what earlier versions kept in the browser only

  // my folders and the shared ones (the shared roots have no parent here: they show at the top)
  const sharedFolders = () => [...shared.roots.map(r => ({ id: r.id, name: r.name, parent: null, owner: r.owner, root: true })), ...shared.folders];
  const isShared = id => !!id && sharedFolders().some(f => f.id === id);
  const byId = id => folders.find(f => f.id === id) || sharedFolders().find(f => f.id === id);
  const kids = id => (isShared(id) ? shared.folders : folders).filter(f => (f.parent || null) === (id || null)).sort((a, b) => a.name.localeCompare(b.name, 'he'));
  const itemsIn = id => (isShared(id) ? shared.items : items).filter(i => (i.folder || null) === (id || null));
  const withShares = id => shares.filter(s => s.folder === id);
  const path = id => { const out = []; for (let f = byId(id); f; f = byId(f.parent)) out.unshift(f.name); return out; };
  const inside = (id, root) => { for (let f = byId(id); f; f = byId(f.parent)) if (f.id === root) return true; return false; };
  const subtree = root => [root, ...[...folders, ...shared.folders].filter(f => f.id !== root && inside(f.id, root)).map(f => f.id)];

  // ----- server

  async function load() {
    try {
      const [d, sh] = await Promise.all([ctx.api('/api/library'), ctx.api('/api/library/shared').catch(() => shared)]);
      folders = d.folders; items = d.items; shares = d.shares || []; shared = sh; loaded = true;
      await migrate();
    } catch (e) { console.warn('library:', e); }
    render();
  }

  // What was kept in the browser by earlier versions moves into the account, once.
  async function migrate() {
    let old = [];
    try { old = JSON.parse(localStorage.getItem(OLD_KEY)) || []; } catch { /* nothing */ }
    if (!old.length) return;
    try {
      for (const h of old.slice().reverse()) {
        if (h.folder) {
          const f = (await ctx.api('/api/library/folders', { method: 'POST', json: { name: h.name } })).folder;
          folders.push(f);
          const r = await ctx.api('/api/library/items', { method: 'POST', json: { items: (h.items || []).map(i => ({ name: i.name, text: i.text, seconds: i.seconds, folder: f.id })) } });
          items.unshift(...r.items);
        } else if (h.text) {
          const r = await ctx.api('/api/library/items', { method: 'POST', json: { name: h.name, text: h.text, seconds: h.seconds } });
          items.unshift(r.item);
        }
      }
      localStorage.removeItem(OLD_KEY);
      ctx.toast('התמלולים הקודמים הועברו לספרייה בחשבון');
    } catch (e) { console.warn('migration:', e); }
  }

  async function saveItem(name, text, seconds, folder) {
    if (!loaded) await load();
    const target = folder === undefined ? saveTarget() : folder;
    const r = await ctx.api('/api/library/items', { method: 'POST', json: { name, text, seconds, folder: target || null } });
    items.unshift(r.item);
    render();
    return r.item;
  }

  async function ensureFolder(name, parent) {
    const r = await ctx.api('/api/library/folders', { method: 'POST', json: { name, parent: parent === undefined ? saveTarget() : parent } });
    folders.push(r.folder);
    render();
    return r.folder.id;
  }

  async function updateText(id, text) {
    const r = await ctx.api('/api/library/items/' + id, { method: 'PUT', json: { text } });
    Object.assign(items.find(i => i.id === id) || {}, r.item);
    render();
  }

  const getText = async id => (await ctx.api((shared.items.some(i => i.id === id) ? '/api/library/shared/items/' : '/api/library/items/') + id)).item;

  // ----- where a new transcript is saved: the folder picked next to the start button

  const saveTarget = () => $('saveTo')?.value || null;

  function renderSaveTo() {
    const sel = $('saveTo');
    if (!sel) return;
    const keep = sel.value || (isShared(cur) ? '' : cur) || '';
    sel.textContent = '';
    sel.append(new Option('בלי תיקייה (ראשי)', ''));
    const walk = (parent, depth) => kids(parent).forEach(f => { sel.append(new Option('  '.repeat(depth) + '📁 ' + f.name, f.id)); walk(f.id, depth + 1); });
    walk(null, 0);
    sel.append(new Option('+ תיקייה חדשה…', '__new'));
    sel.value = [...sel.options].some(o => o.value === keep) ? keep : '';
  }

  $('saveTo').onchange = async () => {
    const sel = $('saveTo');
    if (sel.value !== '__new') return;
    const name = (prompt('שם לתיקייה החדשה:') || '').trim();
    sel.value = '';
    if (!name) return;
    try { const id = await ensureFolder(name, isShared(cur) ? null : cur); sel.value = id; } catch (e) { ctx.toast(e.message); }
  };

  // ----- the list

  function render() {
    $('historyCard').hidden = !loaded || (!items.length && !folders.length && !shared.roots.length);
    renderSaveTo();
    if ($('historyCard').hidden) return;
    const here = itemsIn(cur);
    const readOnly = isShared(cur);
    const nest = cur ? subtree(cur) : null;
    const all = readOnly ? shared.items : items;

    // where we are
    const crumbs = $('libCrumbs');
    crumbs.textContent = '';
    const root = el('button', 'link-btn', 'הספרייה שלי');
    root.onclick = () => { cur = null; render(); };
    crumbs.append(root);
    path(cur).forEach((name, i, all) => {
      crumbs.append(' / ');
      const id = (() => { let f = byId(cur); for (let k = all.length - 1; k > i; k--) f = byId(f.parent); return f.id; })();
      const b = el('button', 'link-btn', name);
      b.onclick = () => { cur = id; render(); };
      crumbs.append(b);
    });
    $('libMeta').textContent = `${nest ? all.filter(i => nest.includes(i.folder)).length : items.length} תמלולים`;
    $('libNewFolder').hidden = readOnly;

    const ul = $('historyList');
    ul.textContent = '';
    const folderRow = f => {
      const pool = isShared(f.id) ? shared.items : items;
      const n = pool.filter(i => subtree(f.id).includes(i.folder)).length;
      const li = document.createElement('li');
      li.className = 'lib-folder';
      const name = el('button', 'name lib-open', '');
      const who = withShares(f.id).length;
      name.append(el('span', '', (f.root ? '👥 ' : '📁 ') + f.name), el('span', 'muted small', ` ${n} תמלולים${f.root ? ' · מאת ' + f.owner : ''}`));
      if (who) name.append(el('span', 'lib-badge', `👥 משותפת (${who})`));
      name.onclick = () => { cur = f.id; render(); };
      const btns = el('div', 'btns', '');
      btns.append(
        act('ZIP', 'כל התמלולים שבתיקייה כקובצי Word בקובץ אחד', () => zipFolder(f)),
        act('למייל שלי', 'שליחת כל התמלולים שבתיקייה למייל שלך', () => mailFolder(f)),
      );
      if (f.root) btns.append(act('עזיבה', 'להפסיק לראות את התיקייה המשותפת', () => leave(f)));
      else if (!isShared(f.id)) btns.append(
        act('שיתוף', 'שיתוף התיקייה עם משתמש אחר', () => shareDialog(f)),
        act('העברה', '', () => moveFolder(f)),
        act('שם', '', () => renameFolder(f)),
        act('מחיקה', '', () => removeFolder(f)),
      );
      li.append(name, btns);
      return li;
    };
    for (const f of kids(cur)) ul.append(folderRow(f));
    for (const it of here) {
      const li = document.createElement('li');
      const name = el('div', 'name', '');
      name.append(el('div', '', it.name), el('div', 'muted small', ctx.fmtDate(it.created) + (it.seconds ? ` · ${Math.max(1, Math.round(it.seconds / 60))} דקות` : '')));
      const btns = el('div', 'btns', '');
      btns.append(act('פתיחה', '', () => open(it), 'btn btn-ghost btn-sm'));
      if (readOnly) btns.append(act('שמירת עותק אצלי', 'העתקה לספרייה שלך', () => copyToMine(it)));
      else btns.append(act('העברה', '', () => moveItem(it)), act('שם', '', () => renameItem(it)), act('מחיקה', '', () => removeItem(it)));
      li.append(name, btns);
      ul.append(li);
    }
    if (!cur && shared.roots.length) {
      const head = document.createElement('li');
      head.className = 'lib-section';
      head.textContent = 'משותף איתי';
      ul.append(head);
      for (const r of sharedFolders().filter(f => f.root)) ul.append(folderRow(r));
    }
    if (!ul.children.length) ul.append(el('li', 'muted', cur ? 'התיקייה ריקה. אפשר להעביר אליה תמלולים או לבחור אותה לפני תמלול.' : 'עוד אין תמלולים.'));
  }

  function act(label, title, fn, cls = 'btn btn-ghost btn-sm') {
    const b = el('button', cls, label);
    if (title) b.title = title;
    b.onclick = async () => { b.disabled = true; try { await fn(); } catch (e) { ctx.toast(e.message || 'הפעולה נכשלה'); } finally { b.disabled = false; } };
    return b;
  }

  async function open(it) {
    const full = await getText(it.id);
    ctx.openTranscript(full.name, full.text, full.seconds, isShared(it.folder) ? '' : full.id); // someone else's: no saving back
  }

  // A transcript someone shared: a copy in my own library.
  async function copyToMine(it) {
    const to = await chooseFolder(`להעתיק את "${it.name}" אל:`, null, null);
    if (to === undefined) return;
    const full = await getText(it.id);
    const r = await ctx.api('/api/library/items', { method: 'POST', json: { name: full.name, text: full.text, seconds: full.seconds, folder: to || null } });
    items.unshift(r.item);
    ctx.toast('נשמר עותק בספרייה שלך');
    render();
  }

  async function leave(f) {
    if (!confirm(`להפסיק לראות את התיקייה "${f.name}"? הבעלים יכול לשתף אותה איתך שוב.`)) return;
    await ctx.api(`/api/library/folders/${f.id}/share/${encodeURIComponent(me())}`, { method: 'DELETE' });
    shared.roots = shared.roots.filter(r => r.id !== f.id);
    if (cur && inside(cur, f.id)) cur = null;
    render();
  }
  const me = () => ctx.email();

  async function renameItem(it) {
    const name = (prompt('שם חדש לתמלול:', it.name) || '').trim();
    if (!name || name === it.name) return;
    const r = await ctx.api('/api/library/items/' + it.id, { method: 'PUT', json: { name } });
    Object.assign(it, r.item);
    render();
  }

  async function removeItem(it) {
    if (!confirm(`למחוק את "${it.name}"? אי אפשר לשחזר.`)) return;
    await ctx.api('/api/library/items/' + it.id, { method: 'DELETE' });
    items = items.filter(i => i.id !== it.id);
    render();
  }

  async function renameFolder(f) {
    const name = (prompt('שם חדש לתיקייה:', f.name) || '').trim();
    if (!name || name === f.name) return;
    Object.assign(f, (await ctx.api('/api/library/folders/' + f.id, { method: 'PUT', json: { name } })).folder);
    render();
  }

  async function removeFolder(f) {
    const ids = subtree(f.id);
    const n = items.filter(i => ids.includes(i.folder)).length;
    if (!confirm(`למחוק את התיקייה "${f.name}"${n ? ` ואת ${n} התמלולים שבה` : ''}? אי אפשר לשחזר.`)) return;
    await ctx.api('/api/library/folders/' + f.id, { method: 'DELETE' });
    folders = folders.filter(x => !ids.includes(x.id));
    items = items.filter(i => !ids.includes(i.folder));
    if (cur && ids.includes(cur)) cur = f.parent || null;
    render();
  }

  async function zipFolder(f) {
    const texts = await folderTexts(f);
    if (texts) await ctx.exportFolder(f.name, texts);
  }

  async function folderTexts(f) {
    const ids = subtree(f.id);
    const list = (isShared(f.id) ? shared.items : items).filter(i => ids.includes(i.folder));
    if (!list.length) { ctx.toast('אין תמלולים בתיקייה'); return null; }
    ctx.toast('מכין את הקובץ…');
    const texts = [];
    for (const it of list) { const full = await getText(it.id); texts.push({ name: full.name, text: full.text, seconds: full.seconds }); }
    return texts;
  }

  // The folder as a zip of Word files, to my own email.
  async function mailFolder(f) {
    if (!ctx.canEmail()) return ctx.upgrade();
    const texts = await folderTexts(f);
    if (!texts) return;
    const zip = ctx.toBase64(await ctx.folderZip(texts));
    const r = await ctx.api('/api/email/folder', { method: 'POST', json: { name: f.name, zip, count: texts.length } });
    ctx.toast('נשלח ל-' + r.to);
  }

  // ----- sharing a folder with another user

  async function shareDialog(f) {
    const dlg = $('libShare');
    $('libShareTitle').textContent = `שיתוף התיקייה "${f.name}"`;
    const list = $('libShareList');
    const draw = () => {
      list.textContent = '';
      for (const s of withShares(f.id)) {
        const li = document.createElement('li');
        li.append(el('span', '', s.email));
        const rm = el('button', 'btn btn-ghost btn-sm', 'הסרה');
        rm.onclick = async () => {
          try {
            await ctx.api(`/api/library/folders/${f.id}/share/${encodeURIComponent(s.email)}`, { method: 'DELETE' });
            shares = shares.filter(x => !(x.folder === f.id && x.email === s.email));
            draw(); render();
          } catch (e) { ctx.toast(e.message); }
        };
        li.append(rm);
        list.append(li);
      }
      if (!list.children.length) list.append(el('li', 'muted', 'התיקייה עוד לא משותפת עם אף אחד'));
    };
    const add = async () => {
      const email = $('libShareEmail').value.trim();
      if (!email) return;
      try {
        const r = await ctx.api(`/api/library/folders/${f.id}/share`, { method: 'POST', json: { email } });
        if (!shares.some(s => s.folder === f.id && s.email === r.email)) shares.push({ folder: f.id, email: r.email });
        $('libShareEmail').value = '';
        draw(); render();
      } catch (e) { ctx.toast(e.message); }
    };
    $('libShareAdd').onclick = add;
    $('libShareEmail').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
    $('libShareClose').onclick = () => dlg.close();
    draw();
    dlg.showModal();
  }

  // ----- moving: a small window with the folders to choose from

  function chooseFolder(title, exclude, current) {
    return new Promise(resolve => {
      const dlg = $('libMove');
      $('libMoveTitle').textContent = title;
      const sel = $('libMoveSelect');
      sel.textContent = '';
      sel.append(new Option('בלי תיקייה (ראשי)', ''));
      const walk = (parent, depth) => kids(parent).forEach(f => {
        if (exclude && inside(f.id, exclude)) return;
        sel.append(new Option('  '.repeat(depth) + '📁 ' + f.name, f.id));
        walk(f.id, depth + 1);
      });
      walk(null, 0);
      sel.append(new Option('+ תיקייה חדשה…', '__new'));
      sel.value = current || '';
      const done = v => { dlg.close(); resolve(v); };
      $('libMoveOk').onclick = async () => {
        if (sel.value === '__new') {
          const name = (prompt('שם לתיקייה החדשה:') || '').trim();
          if (!name) return;
          try { return done(await ensureFolder(name, null)); } catch (e) { ctx.toast(e.message); return; }
        }
        done(sel.value || '');
      };
      $('libMoveCancel').onclick = () => done(undefined);
      dlg.oncancel = () => resolve(undefined);
      dlg.showModal();
    });
  }

  async function moveItem(it) {
    const to = await chooseFolder(`להעביר את "${it.name}" אל:`, null, it.folder);
    if (to === undefined || (to || null) === (it.folder || null)) return;
    Object.assign(it, (await ctx.api('/api/library/items/' + it.id, { method: 'PUT', json: { folder: to || null } })).item);
    render();
  }

  async function moveFolder(f) {
    const to = await chooseFolder(`להעביר את התיקייה "${f.name}" אל:`, f.id, f.parent);
    if (to === undefined || (to || null) === (f.parent || null)) return;
    Object.assign(f, (await ctx.api('/api/library/folders/' + f.id, { method: 'PUT', json: { parent: to || null } })).folder);
    render();
  }

  $('libNewFolder').onclick = async () => {
    const name = (prompt('שם לתיקייה החדשה:') || '').trim();
    if (!name) return;
    try { await ensureFolder(name, isShared(cur) ? null : cur); } catch (e) { ctx.toast(e.message); }
  };

  const reset = () => { folders = []; items = []; shares = []; shared = { roots: [], folders: [], items: [] }; cur = null; loaded = false; render(); };

  // Other transcripts (not the one open now), for summarizing several together: no text here, it is fetched when needed.
  const recent = excludeId => items.filter(i => i.id !== excludeId).slice(0, 30);

  return { load, reset, saveItem, ensureFolder, updateText, getText, recent };
}
