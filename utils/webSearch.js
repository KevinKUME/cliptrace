const axios = require('axios');

// Fetch metadata from URL (title, description, etc.)
async function fetchUrlMetadata(url) {
  try {
    const response = await axios.get(url, {
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });
    
    // Extract title from HTML
    const titleMatch = response.data.match(/<title[^>]*>([^<]*)<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : '';
    
    // Extract meta description
    const descMatch = response.data.match(/<meta[^>]*name="description"[^>]*content="([^"]*)"[^>]*>/i);
    const description = descMatch ? descMatch[1].trim() : '';
    
    return {
      url,
      title,
      description,
      html: response.data.substring(0, 5000) // First 5000 chars for context
    };
  } catch (error) {
    console.error('Error fetching URL:', error.message);
    return { url, title: '', description: '', error: error.message };
  }
}

module.exports = { fetchUrlMetadata };