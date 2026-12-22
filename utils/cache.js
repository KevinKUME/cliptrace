const TTL_MS = parseInt(process.env.CACHE_TTL_MS || String(24 * 60 * 60 * 1000), 10);
const MAX_ENTRIES = parseInt(process.env.CACHE_MAX_ENTRIES || '500', 10);

const store = new Map();

function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    u.hostname = u.hostname.replace(/^www\./i, '').toLowerCase();
    u.protocol = 'https:';
    return u.toString();
  } catch (_) {
    return String(url || '').trim();
  }
}

function get(url) {
  const key = normalizeUrl(url);
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expires) {
    store.delete(key);
    return null;
  }
  return entry.value;
}

function set(url, value) {
  const key = normalizeUrl(url);
  if (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    store.delete(oldest);
  }
  store.set(key, { value, expires: Date.now() + TTL_MS });
}

function size() {
  return store.size;
}

module.exports = { get, set, normalizeUrl, size };
