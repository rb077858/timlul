// "הספרייה שלי": the transcripts kept in the account, in folders the user makes. The same on every device the user signs in
// from. (Server: src/library.js.) Transcripts are saved here automatically when they are done.

export function initLibrary(ctx) {
  const { $, el } = ctx;
  let folders = [];
  let items = [];
  let cur = null;       // the folder being looked at (null = the top)
  let loaded = false;
  const OLD_KEY = 'timlul:history'; // what earlier versions kept in the browser only

  const byId = id => folders.find(f => f.id === id);
  const kids = id => folders.filter(f => (f.parent || null) === (id || null)).sort((a, b) => a.name.localeCompare(b.name, 'he'));
  const path = id => { const out = []; for (let f = byId(id); f; f = byId(f.parent)) out.unshift(f.name); return out; };
  const inside = (id, root) => { for (let f = byId(id); f; f = byId(f.parent)) if (f.id === root) return true; return false; };
  const subtree = root => [root, ...folders.filter(f => f.id !== root && inside(f.id, root)).map(f => f.id)];

  // ----- server

  async function load() {
    try {
      const d = await ctx.api('/api/library');
      folders = d.folders; items = d.items; loaded = true;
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

  const getText = async id => (await ctx.api('/api/library/items/' + id)).item;

  // ----- where a new transcript is saved: the folder picked next to the start button

  const saveTarget = () => $('saveTo')?.value || null;

  function renderSaveTo() {
    const sel = $('saveTo');
    if (!sel) return;
    const keep = sel.value || cur || '';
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
    try { const id = await ensureFolder(name, cur); sel.value = id; } catch (e) { ctx.toast(e.message); }
  };

  // ----- the list

  function render() {
    $('historyCard').hidden = !loaded || (!items.length && !folders.length);
    renderSaveTo();
    if ($('historyCard').hidden) return;
    const here = items.filter(i => (i.folder || null) === cur);
    const nest = cur ? subtree(cur) : null;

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
    $('libMeta').textContent = `${nest ? items.filter(i => nest.includes(i.folder)).length : items.length} תמלולים`;

    const ul = $('historyList');
    ul.textContent = '';
    for (const f of kids(cur)) {
      const n = items.filter(i => subtree(f.id).includes(i.folder)).length;
      const li = document.createElement('li');
      li.className = 'lib-folder';
      const name = el('button', 'name lib-open', '');
      name.append(el('span', '', '📁 ' + f.name), el('span', 'muted small', ` ${n} תמלולים`));
      name.onclick = () => { cur = f.id; render(); };
      const btns = el('div', 'btns', '');
      btns.append(
        act('ZIP', 'כל התמלולים שבתיקייה כקובצי Word בקובץ אחד', () => zipFolder(f)),
        act('העברה', '', () => moveFolder(f)),
        act('שם', '', () => renameFolder(f)),
        act('מחיקה', '', () => removeFolder(f)),
      );
      li.append(name, btns);
      ul.append(li);
    }
    for (const it of here) {
      const li = document.createElement('li');
      const name = el('div', 'name', '');
      name.append(el('div', '', it.name), el('div', 'muted small', ctx.fmtDate(it.created) + (it.seconds ? ` · ${Math.max(1, Math.round(it.seconds / 60))} דקות` : '')));
      const btns = el('div', 'btns', '');
      btns.append(
        act('פתיחה', '', () => open(it), 'btn btn-ghost btn-sm'),
        act('העברה', '', () => moveItem(it)),
        act('שם', '', () => renameItem(it)),
        act('מחיקה', '', () => removeItem(it)),
      );
      li.append(name, btns);
      ul.append(li);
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
    ctx.openTranscript(full.name, full.text, full.seconds, full.id);
  }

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
    const ids = subtree(f.id);
    const list = items.filter(i => ids.includes(i.folder));
    if (!list.length) return ctx.toast('אין תמלולים בתיקייה');
    ctx.toast('מכין את הקובץ…');
    const texts = [];
    for (const it of list) { const full = await getText(it.id); texts.push({ name: full.name, text: full.text, seconds: full.seconds }); }
    await ctx.exportFolder(f.name, texts);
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
    try { await ensureFolder(name, cur); } catch (e) { ctx.toast(e.message); }
  };

  const reset = () => { folders = []; items = []; cur = null; loaded = false; render(); };

  // Other transcripts (not the one open now), for summarizing several together: no text here, it is fetched when needed.
  const recent = excludeId => items.filter(i => i.id !== excludeId).slice(0, 30);

  return { load, reset, saveItem, ensureFolder, updateText, getText, recent };
}
