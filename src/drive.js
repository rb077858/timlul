// A Google Drive link: one audio/video file, or a whole folder of them, to be transcribed like uploaded files.
//
// Only what is shared with "anyone with the link" can be read (the site has no access to a person's own Drive).
// Optional: DRIVE_API_KEY (a Google API key with the Drive API enabled). With it folders are listed through the
// Drive API, which is steadier; without it the public folder page is read.

const ID = /^[A-Za-z0-9_-]{10,120}$/;
const MEDIA_EXT = /\.(mp3|m4a|m4b|wav|ogg|oga|opus|flac|aac|wma|amr|awb|3gp|3ga|aif|aiff|caf|ac3|mka|mp4|mov|webm|mkv|avi|wmv|flv|mpeg|mpg)$/i;
export const MAX_FILES = 60;
const MAX_DEPTH = 3;
const MAX_BYTES = 600 * 1024 * 1024;
const FOLDER_MIME = 'application/vnd.google-apps.folder';

/** { kind: 'file' | 'folder', id } from any Drive/Docs address, or null. */
export function driveLink(input) {
  let u;
  try { u = new URL(String(input || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' || !/^(drive|docs)\.google\.com$/.test(u.hostname)) return null;
  let m = u.pathname.match(/\/folders\/([^/?]+)/);
  if (m && ID.test(m[1])) return { kind: 'folder', id: m[1] };
  m = u.pathname.match(/\/file\/d\/([^/?]+)/);
  if (m && ID.test(m[1])) return { kind: 'file', id: m[1] };
  const id = u.searchParams.get('id');
  if (id && ID.test(id)) return { kind: /folderview|embeddedfolderview/.test(u.pathname) ? 'folder' : 'file', id };
  return null;
}

export const isDriveId = id => ID.test(String(id || ''));
export const isMedia = (name, mime) => /^(audio|video)\//.test(mime || '') || MEDIA_EXT.test(name || '');

const decode = s => String(s)
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .replace(/<[^>]*>/g, '').trim();

// ---------- listing a folder ----------

async function listViaApi(env, id) {
  const out = { files: [], folders: [] };
  let page = '';
  for (let i = 0; i < 10; i++) {
    const q = new URLSearchParams({
      q: `'${id}' in parents and trashed = false`, key: env.DRIVE_API_KEY, pageSize: '200',
      fields: 'nextPageToken,files(id,name,mimeType,size)', orderBy: 'name', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    });
    if (page) q.set('pageToken', page);
    const res = await fetch('https://www.googleapis.com/drive/v3/files?' + q);
    if (!res.ok) throw new Error('api_' + res.status);
    const data = await res.json();
    for (const f of data.files || []) {
      if (f.mimeType === FOLDER_MIME) out.folders.push({ id: f.id, name: f.name });
      else if (isMedia(f.name, f.mimeType)) out.files.push({ id: f.id, name: f.name, size: Number(f.size) || 0 });
    }
    page = data.nextPageToken;
    if (!page) break;
  }
  return out;
}

async function folderTitleViaApi(env, id) {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=name&supportsAllDrives=true&key=${encodeURIComponent(env.DRIVE_API_KEY)}`);
  return res.ok ? (await res.json()).name : '';
}

/** The public folder page: entries look like <div class="flip-entry" id="entry-ID"> … title … */
export function parseFolderPage(html) {
  const out = { title: '', files: [], folders: [] };
  const t = html.match(/<title>([\s\S]*?)<\/title>/i);
  if (t) out.title = decode(t[1]);
  const parts = html.split(/<div class="flip-entry"/).slice(1);
  for (const part of parts) {
    const id = (part.match(/id="entry-([A-Za-z0-9_-]+)"/) || [])[1];
    const name = decode((part.match(/class="flip-entry-title">([\s\S]*?)<\/div>/) || [])[1] || '');
    if (!id || !name) continue;
    if (/\/drive\/folders\/|\/folders\//.test(part.slice(0, 600))) out.folders.push({ id, name });
    else if (isMedia(name)) out.files.push({ id, name, size: 0 });
  }
  return out;
}

/** The folder's own page carries its contents as data: window['_DRIVE_ivd'] = '[[["id",["parent"],"name","mime",…],…]]'
 *  (a JavaScript string with \x and \u escapes). It lists the first ~50 items. */
export function parseIvd(html) {
  const m = html.match(/_DRIVE_ivd['"]?\]?\s*=\s*'((?:[^'\\]|\\.)*)'/);
  if (!m) return null;
  // Undo the JavaScript string escapes in one pass (\xNN, \uNNNN, \n, \\, \', \/ ...); what is left is plain JSON.
  const ESC = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
  const text = m[1].replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[\s\S])/g, (_, e) => (e.length > 1 ? String.fromCharCode(parseInt(e.slice(1), 16)) : ESC[e] ?? e));
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  const out = { title: '', files: [], folders: [], other: 0 };
  const t = html.match(/<title>([\s\S]*?)<\/title>/i);
  if (t) out.title = decode(t[1]);
  for (const row of Array.isArray(data?.[0]) ? data[0] : []) {
    const [id, , name, mime, , , , , size] = row;
    if (typeof id !== 'string' || typeof name !== 'string') continue;
    if (mime === FOLDER_MIME) out.folders.push({ id, name });
    else if (isMedia(name, mime)) out.files.push({ id, name, size: Number(size) || 0 });
    else out.other++;
  }
  return out;
}

async function listViaPage(id) {
  const head = { headers: { 'Accept-Language': 'en', 'User-Agent': 'Mozilla/5.0' } };
  let got = null;
  const res = await fetch(`https://drive.google.com/drive/folders/${id}?hl=en`, head).catch(() => null);
  if (res?.ok) got = parseIvd(await res.text());
  if (got && (got.files.length || got.folders.length)) return got;
  const embedded = await fetch(`https://drive.google.com/embeddedfolderview?id=${id}`, head);
  if (!embedded.ok) throw new Error('page_' + embedded.status);
  return parseFolderPage(await embedded.text());
}

/** { title, files: [{ id, name, size, path }] } for a folder and the folders inside it, or { error, code, status }. */
export async function listFolder(env, id) {
  const files = [];
  let title = '';
  let truncated = false;
  let others = 0;
  const seen = new Set();
  const walk = async (folder, depth, path) => {
    if (seen.has(folder)) return;
    seen.add(folder);
    let got;
    try {
      if (env.DRIVE_API_KEY) {
        got = await listViaApi(env, folder);
        if (!title && depth === 0) title = await folderTitleViaApi(env, folder).catch(() => '');
      } else {
        got = await listViaPage(folder);
        if (!title && depth === 0) title = (got.title || '').replace(/\s*-\s*Google Drive\s*$/i, '');
      }
    } catch (e) {
      if (depth === 0) throw e;
      return;
    }
    others += got.other || 0;
    for (const f of got.files) {
      if (files.length >= MAX_FILES) { truncated = true; return; }
      files.push({ ...f, path });
    }
    if (depth < MAX_DEPTH) for (const sub of got.folders) await walk(sub.id, depth + 1, path ? `${path}/${sub.name}` : sub.name);
  };
  try {
    await walk(id, 0, '');
  } catch {
    return { error: 'התיקייה לא נפתחה. ודאו שהיא משותפת ל"כל מי שיש לו את הקישור" (צפייה)', code: 'folder_private', status: 422 };
  }
  if (!files.length) {
    return { error: others ? `בתיקייה יש ${others} קבצים, אבל אף אחד מהם לא אודיו או וידאו` : 'לא הצלחנו לקרוא קבצים מהתיקייה. ודאו שהיא משותפת ל"כל מי שיש לו את הקישור" (צפייה)', code: 'empty', status: 422 };
  }
  return { title: title || 'תיקייה מ-Google Drive', files, truncated };
}

// ---------- one file ----------

const filenameOf = header => {
  const star = String(header || '').match(/filename\*=UTF-8''([^;]+)/i);
  if (star) { try { return decodeURIComponent(star[1]); } catch { /* fall through */ } }
  const plain = String(header || '').match(/filename="?([^";]+)"?/i);
  return plain ? plain[1] : '';
};

/** The file's bytes. Returns { body, headers, name } or { error, code, status }. */
export async function driveFile(env, id) {
  const url = env.DRIVE_API_KEY
    ? `https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true&key=${encodeURIComponent(env.DRIVE_API_KEY)}`
    : `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`;
  let res;
  try { res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }); } catch {
    return { error: 'Google Drive לא זמין כרגע. נסו שוב בעוד כמה דקות', code: 'drive_down', status: 502 };
  }
  const type = res.headers.get('content-type') || '';
  if (!res.ok || /text\/html|application\/json/.test(type)) {
    res.body?.cancel().catch(() => {});
    const quota = res.status === 429;
    return {
      error: quota ? 'Google הגבילה זמנית הורדות של הקובץ הזה. נסו שוב מאוחר יותר' : 'הקובץ לא נפתח. ודאו שהוא משותף ל"כל מי שיש לו את הקישור" (צפייה)',
      code: quota ? 'drive_quota' : 'drive_private', status: quota ? 429 : 422,
    };
  }
  const length = Number(res.headers.get('content-length'));
  if (length > MAX_BYTES) { res.body?.cancel().catch(() => {}); return { error: 'הקובץ גדול מדי (עד 600MB)', code: 'too_large', status: 413 }; }
  const name = filenameOf(res.headers.get('content-disposition'));
  const headers = { 'Content-Type': type || 'application/octet-stream' };
  if (res.headers.get('content-length')) headers['content-length'] = res.headers.get('content-length');
  if (name) headers['x-title'] = encodeURIComponent(name);
  return { body: res.body, headers, name };
}

/** Name of a single shared file (for the list), without downloading it. */
export async function fileName(env, id) {
  if (env.DRIVE_API_KEY) {
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=name,mimeType,size&supportsAllDrives=true&key=${encodeURIComponent(env.DRIVE_API_KEY)}`).catch(() => null);
    if (res?.ok) { const f = await res.json(); return { name: f.name, size: Number(f.size) || 0, mime: f.mimeType }; }
  }
  const res = await fetch(`https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`, { headers: { 'User-Agent': 'Mozilla/5.0' } }).catch(() => null);
  if (!res) return null;
  const type = res.headers.get('content-type') || '';
  const name = filenameOf(res.headers.get('content-disposition'));
  const size = Number(res.headers.get('content-length')) || 0;
  res.body?.cancel().catch(() => {});
  if (!res.ok || /text\/html|application\/json/.test(type)) return null;
  return { name: name || '', size, mime: type };
}
