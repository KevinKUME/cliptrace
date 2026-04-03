const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');
const { fetchUrlMetadata } = require('../utils/webSearch');

const router = express.Router();

// Rate limiting (simple in-memory)
const requests = new Map();
const RATE_LIMIT = 3; // Free tier: 3 per day
const DAY_MS = 24 * 60 * 60 * 1000;

function checkRateLimit(ip) {
  const now = Date.now();
  const userRequests = requests.get(ip) || [];
  
  // Clean old requests
  const validRequests = userRequests.filter(time => now - time < DAY_MS);
  
  if (validRequests.length >= RATE_LIMIT) {
    return { allowed: false, remaining: 0 };
  }
  
  validRequests.push(now);
  requests.set(ip, validRequests);
  
  return { allowed: true, remaining: RATE_LIMIT - validRequests.length };
}

router.post('/', async (req, res) => {
  const { url } = req.body;
  
  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }
  
  // Check rate limit (use IP or user ID in production)
  const clientIP = req.ip || req.headers['x-forwarded-for'] || 'unknown';
  const rateCheck = checkRateLimit(clientIP);
  
  if (!rateCheck.allowed) {
    return res.status(429).json({ 
      error: 'Rate limit exceeded. Upgrade to Premium for unlimited searches.' 
    });
  }
  
  try {
    // Step 1: Fetch URL metadata
    console.log('Fetching metadata for:', url);
    const metadata = await fetchUrlMetadata(url);
    
    if (metadata.error) {
      return res.status(400).json({ error: 'Could not fetch URL content' });
    }
    
    // Step 2: Send to Claude for analysis
    const anthropic = new Anthropic({
      apiKey: process.env.CLAUDE_API_KEY
    });
    
    const prompt = `
You are CinemaTrace, a movie identification assistant. Analyze the following URL metadata and identify the movie being shown in the clip.

URL: ${metadata.url}
Title: ${metadata.title}
Description: ${metadata.description}

Based on this metadata, identify:
1. The movie name (most likely match)
2. Release year
3. Confidence level (High/Medium/Low)
4. Brief reasoning for your conclusion

If this is clearly NOT a movie clip, say so.

Respond in this JSON format:
{
  "movieName": "Movie Title",
  "year": "YYYY",
  "confidence": "High/Medium/Low",
  "reasoning": "Brief explanation",
  "isMovieClip": true/false
}
`;

    const message = await anthropic.messages.create({
      model: process.env.CLAUDE_MODEL || 'claude-4-2-sonnet-20260120',
      max_tokens: 500,
      messages: [{ role: 'user', content: prompt }]
    });
    
    // Parse Claude's response
    let result;
    try {
      const content = message.content[0].text;
      // Extract JSON from response
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      result = jsonMatch ? JSON.parse(jsonMatch[0]) : null;
    } catch (parseError) {
      result = {
        movieName: "Unknown",
        year: "Unknown",
        confidence: "Low",
        reasoning: "Could not parse AI response",
        isMovieClip: false
      };
    }
    
    res.json({
      success: true,
      result,
      metadata: {
        title: metadata.title,
        description: metadata.description
      },
      remaining: rateCheck.remaining
    });
    
  } catch (error) {
    console.error('Analysis error:', error);
    res.status(500).json({ error: 'Analysis failed', details: error.message });
  }
});

module.exports = router;