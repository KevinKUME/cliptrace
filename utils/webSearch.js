const axios = require('axios');

// ─── oEmbed endpoints for major platforms ───────────────────────────────────
const OEMBED_PROVIDERS = [
  {
    name: 'YouTube',
    match: /youtube\.com|youtu\.be/i,
    endpoint: (url) => `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`
  },
  {
    name: 'TikTok',
    match: /tiktok\.com/i,
    endpoint: (url) => `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`
  },
  {
    name: 'Twitter/X',
    match: /twitter\.com|x\.com/i,
    endpoint: (url) => `https://publish.twitter.com/oembed?url=${encodeURIComponent(url)}`
  },
  {
    name: 'Instagram',
    match: /instagram\.com/i,
    endpoint: (url) => `https://graph.facebook.com/v17.0/instagram_oembed?url=${encodeURIComponent(url)}&access_token=${process.env.INSTAGRAM_TOKEN || ''}`
  },
  {
    name: 'Vimeo',
    match: /vimeo\.com/i,
    endpoint: (url) => `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(url)}`
  }
];

// ─── Try oEmbed first (most reliable for social platforms) ──────────────────
async function tryOEmbed(url) {
  const provider = OEMBED_PROVIDERS.find(p => p.match.test(url));
  if (!provider) return null;

  try {
    const response = await axios.get(provider.endpoint(url), {
      timeout: 8000,
      headers: { 'User-Agent': 'CinemaTrace/1.0 (movie identification service)' }
    });

    const data = response.data;
    return {
      source: provider.name,
      title: data.title || '',
      description: data.author_name ? `Posted by ${data.author_name}` : '',
      authorName: data.author_name || '',
      thumbnailUrl: data.thumbnail_url || '',
      html: data.html || '',
      raw: data
    };
  } catch (err) {
    console.warn(`oEmbed failed for ${provider.name}:`, err.message);
    return null;
  }
}

// ─── Fallback: scrape the page directly ─────────────────────────────────────
async function scrapePageMetadata(url) {
  try {
    const response = await axios.get(url, {
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5'
      },
      maxRedirects: 5
    });

    const html = response.data || '';

    // Title
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : '';

    // Meta description
    const descMatch = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*name=["']description["']/i);
    const description = descMatch ? descMatch[1].trim() : '';

    // Open Graph title (often more descriptive)
    const ogTitleMatch = html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']/i);
    const ogTitle = ogTitleMatch ? ogTitleMatch[1].trim() : '';

    // Open Graph description
    const ogDescMatch = html.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:description["']/i);
    const ogDescription = ogDescMatch ? ogDescMatch[1].trim() : '';

    // Twitter card title
    const twTitleMatch = html.match(/<meta[^>]*name=["']twitter:title["'][^>]*content=["']([^"']+)["']/i);
    const twTitle = twTitleMatch ? twTitleMatch[1].trim() : '';

    return {
      source: 'scrape',
      title: ogTitle || twTitle || title,
      description: ogDescription || description,
      rawHtml: html.substring(0, 3000)
    };
  } catch (err) {
    console.error('Scrape failed:', err.message);
    return { source: 'scrape', title: '', description: '', error: err.message };
  }
}

// ─── Main export: try oEmbed first, fall back to scraping ───────────────────
async function fetchUrlMetadata(url) {
  console.log(`[webSearch] Fetching metadata for: ${url}`);

  // 1. Try oEmbed (best quality for social platforms)
  const oEmbed = await tryOEmbed(url);
  if (oEmbed && oEmbed.title) {
    console.log(`[webSearch] oEmbed success via ${oEmbed.source}: "${oEmbed.title}"`);
    return {
      url,
      platform: oEmbed.source,
      title: oEmbed.title,
      description: oEmbed.description,
      authorName: oEmbed.authorName,
      thumbnailUrl: oEmbed.thumbnailUrl,
      method: 'oembed'
    };
  }

  // 2. Fall back to page scraping
  console.log(`[webSearch] Falling back to page scrape...`);
  const scraped = await scrapePageMetadata(url);
  return {
    url,
    platform: 'unknown',
    title: scraped.title,
    description: scraped.description,
    method: 'scrape',
    error: scraped.error || null
  };
}

module.exports = { fetchUrlMetadata };
