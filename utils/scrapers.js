const axios = require('axios');

const UA = 'Mozilla/5.0 (compatible; ClipTrace/1.0; +https://cliptrace.pointwoebegone.com)';

function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function firstYear(value) {
  const m = String(value || '').match(/(19|20)\d{2}/);
  return m ? parseInt(m[0], 10) : null;
}

function titlesMatch(a, b) {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length > nb.length ? na : nb;
  if (shorter.length >= 4 && longer.includes(shorter) && shorter.length / longer.length >= 0.6) return true;
  return false;
}

async function imdbLookup(title, year) {
  const q = encodeURIComponent(String(title || '').trim());
  if (!q) return null;
  try {
    const res = await axios.get(`https://v3.sg.media-imdb.com/suggestion/x/${q}.json`, {
      timeout: 6000,
      headers: { 'User-Agent': UA }
    });
    const items = Array.isArray(res.data?.d) ? res.data.d : [];
    const candidates = items.filter(it => /^tt\d+$/.test(it.id || '') && it.l);
    if (!candidates.length) return null;

    const wantedYear = firstYear(year);
    let best = null;
    let bestScore = -1;
    for (const item of candidates) {
      const itemYear = firstYear(item.y);
      let score = 0;
      if (normalizeTitle(title) === normalizeTitle(item.l)) score += 6;
      else if (titlesMatch(title, item.l)) score += 4;
      else if (titlesMatch(title, item.y)) score += 1;
      if (wantedYear && itemYear) {
        const diff = Math.abs(wantedYear - itemYear);
        if (diff === 0) score += 3;
        else if (diff === 1) score += 2;
        else if (diff > 3) score -= 2;
      }
      if (item.q) score += 1;
      if (item.qid && /tv/i.test(item.qid)) score += 1;
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }
    if (!best || bestScore < 5) return null;
    return {
      imdbId: best.id,
      title: best.l,
      year: best.y || null,
      stars: best.s || null,
      type: best.qid || best.q || null,
      url: `https://www.imdb.com/title/${best.id}/`,
      strong: titlesMatch(title, best.l)
    };
  } catch (err) {
    console.warn('[scrapers] IMDb lookup failed:', err.message);
    return null;
  }
}

async function wikipediaLookup(title, year) {
  const query = String(title || '').trim();
  if (!query) return null;
  try {
    const search = await axios.get('https://en.wikipedia.org/w/api.php', {
      timeout: 6000,
      headers: { 'User-Agent': UA },
      params: {
        action: 'query',
        list: 'search',
        srsearch: year ? `${query} ${year} film` : `${query} film`,
        srlimit: 3,
        format: 'json',
        origin: '*'
      }
    });
    const hits = search.data?.query?.search || [];
    if (!hits.length) return null;
    const top = hits.find(h => titlesMatch(query, h.title)) || hits[0];
    const pageTitle = top.title;
    const summary = await axios.get(
      `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle.replace(/ /g, '_'))}`,
      { timeout: 6000, headers: { 'User-Agent': UA } }
    );
    const data = summary.data || {};
    const extract = data.extract || '';
    const description = data.description || '';
    return {
      title: data.title || pageTitle,
      description,
      extract: extract.slice(0, 700),
      url: data.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(pageTitle.replace(/ /g, '_'))}`,
      strong: titlesMatch(query, data.title || pageTitle)
    };
  } catch (err) {
    console.warn('[scrapers] Wikipedia lookup failed:', err.message);
    return null;
  }
}

// Cross-check an AI identification against public film databases.
async function verifyIdentification(result) {
  const title = result?.movieName;
  if (!title) return null;
  const year = result.year;
  const [imdb, wiki] = await Promise.all([
    imdbLookup(title, year),
    wikipediaLookup(title, year)
  ]);

  const sources = [];
  if (imdb) sources.push({ name: 'IMDb', url: imdb.url, title: imdb.title, year: imdb.year });
  if (wiki) sources.push({ name: 'Wikipedia', url: wiki.url, title: wiki.title });

  const verified = Boolean((imdb && imdb.strong) || (wiki && wiki.strong));
  const canonicalTitle = (imdb && imdb.strong && imdb.title) || (wiki && wiki.strong && wiki.title) || null;
  const canonicalYear = (imdb && imdb.strong && imdb.year) || null;

  return {
    verified,
    title: canonicalTitle,
    year: canonicalYear,
    imdb,
    wiki,
    sources
  };
}

module.exports = { verifyIdentification, imdbLookup, wikipediaLookup, normalizeTitle, titlesMatch };
