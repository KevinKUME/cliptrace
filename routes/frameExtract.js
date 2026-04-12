const axios = require('axios');

/**
 * Extract video ID from various platform URLs
 */
function extractYouTubeId(url) {
  const match = url.match(/(?:v=|\/|youtu\.be\/)([0-9A-Za-z_-]{11})/);
  return match ? match[1] : null;
}

function extractTikTokId(url) {
  // TikTok URLs: tiktok.com/@username/video/1234567890
  const match = url.match(/tiktok\.com\/@.*?\/video\/(\d+)/);
  return match ? match[1] : null;
}

/**
 * Get YouTube thumbnail URLs (multiple qualities)
 * Returns array of URLs from highest to lowest quality
 */
function getYouTubeThumbnails(videoId) {
  if (!videoId) return [];

  // Quality order: maxres (1280x720) > sd (640x480) > hq (480x360) > mq (320x180)
  // Note: maxresdefault doesn't exist for all videos [^48^][^50^]
  return [
    `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
    `https://i.ytimg.com/vi/${videoId}/sddefault.jpg`,
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
    `https://i.ytimg.com/vi/${videoId}/0.jpg` // Full size frame
  ];
}

/**
 * Fetch image and convert to base64
 */
async function imageToBase64(imageUrl) {
  try {
    const response = await axios.get(imageUrl, {
      responseType: 'arraybuffer',
      timeout: 5000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Clipscene/1.0)'
      }
    });

    const buffer = Buffer.from(response.data, 'binary');
    const base64 = buffer.toString('base64');

    // Detect content type from response headers or default to jpeg
    const contentType = response.headers['content-type'] || 'image/jpeg';
    return {
      data: base64,
      mediaType: contentType
    };
  } catch (err) {
    console.error(`[frameExtract] Failed to fetch image: ${imageUrl}`, err.message);
    return null;
  }
}

/**
 * Try multiple thumbnail URLs and return the first working one as base64
 */
async function getWorkingThumbnail(urls) {
  for (const url of urls) {
    const result = await imageToBase64(url);
    if (result) {
      console.log(`[frameExtract] Using thumbnail: ${url}`);
      return result;
    }
  }
  return null;
}

/**
 * Main export: Get video thumbnail for AI analysis
 * Supports YouTube (direct thumbnails) and TikTok (oEmbed thumbnail)
 */
async function getVideoThumbnail(url) {
  console.log(`[frameExtract] Extracting thumbnail for: ${url}`);

  // YouTube
  if (url.includes('youtube.com') || url.includes('youtu.be')) {
    const videoId = extractYouTubeId(url);
    if (!videoId) {
      console.error('[frameExtract] Could not extract YouTube video ID');
      return null;
    }

    const urls = getYouTubeThumbnails(videoId);
    return await getWorkingThumbnail(urls);
  }

  // TikTok - use oEmbed to get thumbnail [^56^]
  if (url.includes('tiktok.com')) {
    try {
      const oembedUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`;
      const response = await axios.get(oembedUrl, { timeout: 5000 });
      const thumbnailUrl = response.data?.thumbnail_url;

      if (thumbnailUrl) {
        return await imageToBase64(thumbnailUrl);
      }
    } catch (err) {
      console.error('[frameExtract] TikTok oEmbed failed:', err.message);
    }
    return null;
  }

  // Twitter/X - no reliable thumbnail extraction
  if (url.includes('twitter.com') || url.includes('x.com')) {
    console.log('[frameExtract] Twitter/X thumbnails not reliably extractable');
    return null;
  }

  return null;
}

/**
 * Check if URL is from a platform we can extract thumbnails from
 */
function isVisualAnalysisSupported(url) {
  return url.includes('youtube.com') || 
         url.includes('youtu.be') || 
         url.includes('tiktok.com');
}

module.exports = {
  getVideoThumbnail,
  isVisualAnalysisSupported,
  imageToBase64
};
