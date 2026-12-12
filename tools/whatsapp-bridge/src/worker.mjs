// Calls to the site (the Cloudflare Worker), signed with the shared secret.
export function makeWorker({ siteUrl, token, log }) {
  const base = String(siteUrl).replace(/\/+$/, '');
  async function call(path, { method = 'GET', body, headers = {}, timeout = 60000 } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, ...headers },
      body,
      signal: AbortSignal.timeout(timeout),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || data.error || 'site ' + res.status);
      err.code = data.error;
      err.status = res.status;
      throw err;
    }
    return data;
  }
  const json = (path, obj) => call(path, { method: 'POST', body: JSON.stringify(obj), headers: { 'Content-Type': 'application/json' } });
  return {
    hello: (url, version) => json('/api/wa/bridge/hello', { url, version }),
    settings: sid => call('/api/wa/bridge/settings?sid=' + sid),
    linked: (sid, phone, name) => json('/api/wa/bridge/linked?sid=' + sid, { phone, name }),
    transcribe(sid, audio, { seconds, chat, sender, isGroup, mimetype }) {
      const q = new URLSearchParams({ sid, seconds: String(seconds || 0), chat: chat || '', sender: sender || '', group: isGroup ? '1' : '0' });
      return call('/api/wa/bridge/transcribe?' + q, {
        method: 'POST', body: audio, timeout: 180000,
        headers: { 'Content-Type': (mimetype || 'audio/ogg').split(';')[0] },
      });
    },
    log,
  };
}
