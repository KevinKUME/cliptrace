const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const axios = require('axios');
const cheerio = require('cheerio');

// ─── yt-dlp: reliable metadata for platforms that block page scraping ───────
function findYtDlp() {
  if (process.env.YT_DLP_PATH && fs.existsSync(process.env.YT_DLP_PATH)) {
    return process.env.YT_DLP_PATH;
  }
  const bundled = path.join(
    __dirname,
    '..',
    'bin',
    process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
  );
  if (fs.existsSync(bundled)) return bundled;
  return process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
}

function extractWithYtDlp(url) {
  return new Promise((resolve) => {
    execFile(
      findYtDlp(),
      ['--skip-download', '--no-warnings', '--no-playlist', '--no-progress', '-J', url],
      { timeout: 45000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) {
          console.warn('[webSearch] yt-dlp failed:', err.message);
          return resolve(null);
        }
        try {
          const data = JSON.parse(stdout);
          const extractor = String(data.extractor_key || data.extractor || '').toLowerCase();
          const platform = extractor.includes('tiktok') ? 'TikTok'
            : extractor.includes('instagram') ? 'Instagram'
            : extractor.includes('twitter') ? 'Twitter/X'
            : extractor.includes('youtube') ? 'YouTube'
            : (data.extractor || 'unknown');
          resolve({
            source: 'yt-dlp',
            platform,
            title: data.title || data.fulltitle || '',
            description: data.description || '',
            authorName: data.uploader || data.creator || data.channel || data.uploader_id || '',
            thumbnailUrl: data.thumbnail || '',
            duration: data.duration || null
          });
        } catch (parseErr) {
          console.warn('[webSearch] yt-dlp JSON parse failed:', parseErr.message);
          resolve(null);
        }
      }
    );
  });
}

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
      headers: { 'User-Agent': 'ClipTrace/1.0 (movie identification service)' }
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
    const $ = cheerio.load(html);

    // Title
    const title = $('title').text().trim() || 
                  $('meta[property="og:title"]').attr('content') || 
                  $('meta[name="twitter:title"]').attr('content') || '';

    // Description
    const description = $('meta[name="description"]').attr('content') || 
                        $('meta[property="og:description"]').attr('content') || 
                        $('meta[name="twitter:description"]').attr('content') || '';

    return {
      source: 'scrape',
      title: title,
      description: description,
      rawHtml: html.substring(0, 3000)
    };
  } catch (err) {
    console.error('Scrape failed:', err.message);
    return { source: 'scrape', title: '', description: '', error: err.message };
  }
}

// ─── Scrape YouTube comments for crowd-sourced movie identification ───────────
async function scrapeYouTubeComments(videoId) {
  // Note: This requires YouTube Data API v3 - scraping comments directly violates ToS
  // We'll use the API if key is available, otherwise skip

  if (!process.env.YOUTUBE_API_KEY) {
    console.log('[webSearch] No YouTube API key, skipping comment analysis');
    return null;
  }

  try {
    const apiUrl = `https://www.googleapis.com/youtube/v3/commentThreads?part=snippet&videoId=${videoId}&maxResults=20&key=${process.env.YOUTUBE_API_KEY}`;
    const response = await axios.get(apiUrl, { timeout: 5000 });

    const comments = response.data.items?.map(item => {
      return item.snippet?.topLevelComment?.snippet?.textDisplay || '';
    }) || [];

    // Filter comments that might contain movie answers
    const relevantComments = comments.filter(comment => {
      const lower = comment.toLowerCase();
      return lower.includes('movie') || 
             lower.includes('film') || 
             lower.includes('from') ||
             lower.includes('name') ||
             lower.includes('called') ||
             lower.includes('is this');
    });

    return {
      allComments: comments.slice(0, 10),
      relevantComments: relevantComments.slice(0, 5)
    };
  } catch (err) {
    console.error('[webSearch] YouTube API error:', err.message);
    return null;
  }
}

// ─── Main export: try oEmbed first, fall back to scraping ───────────────────
async function fetchUrlMetadata(url) {
  console.log(`[webSearch] Fetching metadata for: ${url}`);

  // 1. Try oEmbed (best quality for social platforms)
  const oEmbed = await tryOEmbed(url);
  if (oEmbed && oEmbed.title) {
    console.log(`[webSearch] oEmbed success via ${oEmbed.source}: "${oEmbed.title}"`);

    // Try to get YouTube comments if available
    let comments = null;
    if (oEmbed.source === 'YouTube') {
      const videoId = url.match(/(?:v=|\/|youtu\.be\/)([0-9A-Za-z_-]{11})/)?.[1];
      if (videoId) {
        comments = await scrapeYouTubeComments(videoId);
      }
    }

    return {
      url,
      platform: oEmbed.source,
      title: oEmbed.title,
      description: oEmbed.description,
      authorName: oEmbed.authorName,
      thumbnailUrl: oEmbed.thumbnailUrl,
      method: 'oembed',
      comments: comments
    };
  }

  // 2. Try yt-dlp (handles TikTok and other sites that block scraping/oEmbed)
  const yt = await extractWithYtDlp(url);
  if (yt && (yt.title || yt.description)) {
    console.log(`[webSearch] yt-dlp success (${yt.platform}): "${yt.title}"`);
    return {
      url,
      platform: yt.platform,
      title: yt.title,
      description: yt.description,
      authorName: yt.authorName,
      thumbnailUrl: yt.thumbnailUrl,
      method: 'yt-dlp',
      comments: null
    };
  }

  // 3. Fall back to page scraping
  console.log(`[webSearch] Falling back to page scrape...`);
  const scraped = await scrapePageMetadata(url);
  return {
    url,
    platform: 'unknown',
    title: scraped.title,
    description: scraped.description,
    method: 'scrape',
    error: scraped.error || null,
    comments: null
  };
}

module.exports = { fetchUrlMetadata, findYtDlp };
