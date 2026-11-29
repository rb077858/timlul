// The user's library: transcripts kept in the account (in the Store), in folders the user makes, available from any device.
// Everything is private to the signed-in email. The text is the transcript as the user edited it.

export const LIMITS = { folders: 300, items: 2000, itemChars: 3_000_000, totalChars: 150_000_000, depth: 5, name: 120 };

const clean = (s, max = LIMITS.name) => String(s ?? '').replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Adds the library tables and the methods on the Store (kept here so store.js stays about usage). */
export function libraryTables(sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS lib_folders (id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, parent TEXT, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS lib_folders_email ON lib_folders(email);
    CREATE TABLE IF NOT EXISTS lib_items (
      id TEXT PRIMARY KEY, email TEXT NOT NULL, folder TEXT, name TEXT NOT NULL, text TEXT NOT NULL, seconds REAL NOT NULL DEFAULT 0,
      created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS lib_items_email ON lib_items(email, folder);
  `);
}

// Runs a DELETE and says how many rows went.
const removed = (sql, query, ...args) => { const c = sql.exec(query, ...args); c.toArray(); return c.rowsWritten; };

export const libraryMethods = {
  libList(email) {
    return {
      folders: this.sql.exec('SELECT id, name, parent, created FROM lib_folders WHERE email = ? ORDER BY name', email).toArray(),
      items: this.sql.exec('SELECT id, folder, name, seconds, created, updated, LENGTH(text) AS chars FROM lib_items WHERE email = ? ORDER BY created DESC', email).toArray(),
    };
  },

  libItem(email, id) {
    return this.one('SELECT id, folder, name, text, seconds, created, updated FROM lib_items WHERE id = ? AND email = ?', id, email);
  },

  libFolder(email, id) {
    return this.one('SELECT id, name, parent FROM lib_folders WHERE id = ? AND email = ?', id, email);
  },

  libDepth(email, id) {
    let depth = 0;
    for (let cur = id; cur && depth < 50; depth++) cur = this.libFolder(email, cur)?.parent || null;
    return depth;
  },

  // Is `maybeInside` the folder `id` itself or somewhere under it? (moving a folder into itself is refused)
  libInside(email, maybeInside, id) {
    for (let cur = maybeInside, n = 0; cur && n < 50; n++) {
      if (cur === id) return true;
      cur = this.libFolder(email, cur)?.parent || null;
    }
    return false;
  },

  libAddFolder(email, name, parent) {
    name = clean(name);
    if (!name) return { error: 'bad_request', message: 'צריך שם לתיקייה' };
    if (parent && !this.libFolder(email, parent)) return { error: 'not_found', message: 'התיקייה לא נמצאה' };
    if (parent && this.libDepth(email, parent) >= LIMITS.depth) return { error: 'too_deep', message: 'יותר מדי תיקיות בתוך תיקיות' };
    if (this.one('SELECT COUNT(*) AS n FROM lib_folders WHERE email = ?', email).n >= LIMITS.folders) return { error: 'limit', message: 'הגעת למספר התיקיות המרבי' };
    const id = crypto.randomUUID();
    this.sql.exec('INSERT INTO lib_folders (id, email, name, parent, created) VALUES (?, ?, ?, ?, ?)', id, email, name, parent || null, Date.now());
    return { folder: { id, name, parent: parent || null } };
  },

  libEditFolder(email, id, patch) {
    const f = this.libFolder(email, id);
    if (!f) return { error: 'not_found', message: 'התיקייה לא נמצאה' };
    let name = f.name;
    let parent = f.parent;
    if (patch.name !== undefined) { name = clean(patch.name); if (!name) return { error: 'bad_request', message: 'צריך שם לתיקייה' }; }
    if (patch.parent !== undefined) {
      parent = patch.parent || null;
      if (parent && !this.libFolder(email, parent)) return { error: 'not_found', message: 'תיקיית היעד לא נמצאה' };
      if (parent && this.libInside(email, parent, id)) return { error: 'bad_request', message: 'אי אפשר להעביר תיקייה לתוך עצמה' };
      if (parent && this.libDepth(email, parent) >= LIMITS.depth) return { error: 'too_deep', message: 'יותר מדי תיקיות בתוך תיקיות' };
    }
    this.sql.exec('UPDATE lib_folders SET name = ?, parent = ? WHERE id = ? AND email = ?', name, parent, id, email);
    return { folder: { id, name, parent } };
  },

  // A folder goes with everything in it.
  libDeleteFolder(email, id) {
    if (!this.libFolder(email, id)) return { error: 'not_found', message: 'התיקייה לא נמצאה' };
    const all = [id];
    for (let i = 0; i < all.length; i++) {
      for (const r of this.sql.exec('SELECT id FROM lib_folders WHERE parent = ? AND email = ?', all[i], email).toArray()) all.push(r.id);
    }
    let items = 0;
    for (const f of all) {
      items += removed(this.sql, 'DELETE FROM lib_items WHERE folder = ? AND email = ?', f, email);
      this.sql.exec('DELETE FROM lib_folders WHERE id = ? AND email = ?', f, email);
    }
    return { ok: true, folders: all.length, items };
  },

  libAddItem(email, { name, text, seconds, folder }) {
    text = String(text ?? '');
    name = clean(name) || 'תמלול';
    if (!text.trim()) return { error: 'bad_request', message: 'אין טקסט לשמירה' };
    if (text.length > LIMITS.itemChars) return { error: 'too_large', message: 'התמלול ארוך מדי לשמירה' };
    if (folder && !this.libFolder(email, folder)) return { error: 'not_found', message: 'התיקייה לא נמצאה' };
    const have = this.one('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(text)), 0) AS chars FROM lib_items WHERE email = ?', email);
    if (have.n >= LIMITS.items || have.chars + text.length > LIMITS.totalChars) return { error: 'limit', message: 'הספרייה מלאה. אפשר למחוק תמלולים ישנים' };
    const id = crypto.randomUUID();
    const now = Date.now();
    this.sql.exec('INSERT INTO lib_items (id, email, folder, name, text, seconds, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, email, folder || null, name, text, Math.max(0, Math.round(Number(seconds) || 0)), now, now);
    return { item: { id, folder: folder || null, name, seconds: Math.round(Number(seconds) || 0), created: now, updated: now, chars: text.length } };
  },

  libEditItem(email, id, patch) {
    const it = this.libItem(email, id);
    if (!it) return { error: 'not_found', message: 'התמלול לא נמצא' };
    const next = { name: it.name, text: it.text, folder: it.folder };
    if (patch.name !== undefined) next.name = clean(patch.name) || it.name;
    if (patch.text !== undefined) {
      next.text = String(patch.text);
      if (!next.text.trim()) return { error: 'bad_request', message: 'אין טקסט לשמירה' };
      if (next.text.length > LIMITS.itemChars) return { error: 'too_large', message: 'התמלול ארוך מדי לשמירה' };
    }
    if (patch.folder !== undefined) {
      next.folder = patch.folder || null;
      if (next.folder && !this.libFolder(email, next.folder)) return { error: 'not_found', message: 'התיקייה לא נמצאה' };
    }
    const now = Date.now();
    this.sql.exec('UPDATE lib_items SET name = ?, text = ?, folder = ?, updated = ? WHERE id = ? AND email = ?', next.name, next.text, next.folder, now, id, email);
    return { item: { id, folder: next.folder, name: next.name, seconds: it.seconds, created: it.created, updated: now, chars: next.text.length } };
  },

  libDeleteItem(email, id) {
    return { ok: removed(this.sql, 'DELETE FROM lib_items WHERE id = ? AND email = ?', id, email) > 0 };
  },
};
