const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');
const { fetchUrlMetadata } = require('../utils/webSearch');

const router = express.Router();

// ─── Rate limiting (in-memory, free tier) ───────────────────────────────────
const requestLog = new Map();
const RATE_LIMIT = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

function checkRateLimit(ip) {
  const now = Date.now();
  const history = (requestLog.get(ip) || []).filter(t => now - t < DAY_MS);

  if (history.length >= RATE_LIMIT) {
    return { allowed: false, remaining: 0 };
  }

  history.push(now);
  requestLog.set(ip, history);
  return { allowed: true, remaining: RATE_LIMIT - history.length };
}

// ─── Dev bypass check ────────────────────────────────────────────────────────
// Set DEV_KEY=your_secret in Render environment variables
// Pass it as header: x-dev-key: your_secret
function isDevRequest(req) {
  const devKey = process.env.DEV_KEY;
  if (!devKey) return false;
  return req.headers['x-dev-key'] === devKey;
}

// ─── Build a rich prompt from metadata ──────────────────────────────────────
function buildPrompt(metadata) {
  const lines = [
    `URL: ${metadata.url}`,
    metadata.platform    ? `Platform: ${metadata.platform}` : null,
    metadata.title       ? `Video Title: ${metadata.title}` : null,
    metadata.description ? `Description: ${metadata.description}` : null,
    metadata.authorName  ? `Channel/Posted by: ${metadata.authorName}` : null,
  ].filter(Boolean).join('\n');

  return `
You are CinemaTrace, an expert film and TV identification assistant.

A user pasted a clip URL from a social media platform. Using the metadata extracted from that URL, identify which movie OR TV show / animated series the clip is from.

Metadata extracted from the URL:
${lines}

Instructions:
- This could be a MOVIE, a TV SHOW, or an ANIMATED SERIES — identify whichever it is.
- Video titles on YouTube often follow patterns like:
    "Show Name - Episode/Scene Description"
    "Movie Name | Funny Moments"
    "Character Name being funny for X minutes"
  Extract the actual show or movie name from these patterns.
- Well known animated series count — e.g. "The Amazing World of Gumball", "Avatar: The Last Airbender", "Rick and Morty" are all valid identifications.
- If the title or description explicitly names the show/movie, use that — set confidence to "High".
- If you can infer it from character names, quotes, or context, set confidence to "Medium".
- If you genuinely cannot identify it at all, still return your best guess with confidence "Low" and isMovieClip: true — do NOT give up just because it's ambiguous.
- ONLY set isMovieClip to false if it is completely unrelated to any film or TV content (e.g. a cooking vlog, sports match, news broadcast).

Respond ONLY with valid JSON, no extra text, no markdown:
{
  "movieName": "Full Title of Movie or Show",
  "type": "Movie | TV Show | Animated Series",
  "year": "YYYY or YYYY-present for ongoing shows",
  "confidence": "High | Medium | Low",
  "reasoning": "One or two sentences explaining how you identified this.",
  "director": "Director name if a movie, Creator name if a show, else null",
  "notablecast": ["Actor/Voice Actor 1", "Actor/Voice Actor 2"],
  "genres": ["Genre 1", "Genre 2"],
  "isMovieClip": true
}
`.trim();
}

// ─── Route: POST /api/analyze ────────────────────────────────────────────────
router.post('/', async (req, res) => {
  const { url } = req.body;

  if (!url || typeof url !== 'string' || !url.startsWith('http')) {
    return res.status(400).json({
      success: false,
      error: 'A valid URL is required.'
    });
  }

  // ── Dev bypass — skip rate limit entirely ──────────────────────────────────
  const devMode = isDevRequest(req);
  let rateCheck = { allowed: true, remaining: 999 };

  if (!devMode) {
    const clientIP = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip || 'unknown';
    rateCheck = checkRateLimit(clientIP);

    if (!rateCheck.allowed) {
      return res.status(429).json({
        success: false,
        error: 'Daily limit reached. Upgrade to Premium for unlimited searches.',
        remaining: 0
      });
    }
  } else {
    console.log('[analyze] Dev mode — rate limit bypassed');
  }

  try {
    // ── Step 1: Fetch real metadata from the URL ─────────────────────────────
    console.log(`[analyze] Processing URL: ${url}`);
    const metadata = await fetchUrlMetadata(url);

    if (!metadata.title && !metadata.description) {
      return res.status(422).json({
        success: false,
        error: 'Could not extract any information from that URL. The platform may be blocking requests, or the link may be private or expired.'
      });
    }

    console.log(`[analyze] Metadata — title: "${metadata.title}" | platform: ${metadata.platform} | method: ${metadata.method}`);

    // ── Step 2: Send enriched metadata to Claude ─────────────────────────────
    const anthropic = new Anthropic({
      apiKey: process.env.CLAUDE_API_KEY
    });

    const message = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 700,
      messages: [
        { role: 'user', content: buildPrompt(metadata) }
      ]
    });

    // ── Step 3: Parse Claude's JSON response ─────────────────────────────────
    let result = null;
    try {
      const text = message.content[0].text.trim();
      console.log(`[analyze] Claude raw response: ${text}`);
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) result = JSON.parse(jsonMatch[0]);
    } catch (parseErr) {
      console.error('[analyze] JSON parse error:', parseErr.message);
    }

    if (!result) {
      return res.status(500).json({
        success: false,
        error: 'AI returned an unexpected response. Please try again.'
      });
    }

    if (!result.isMovieClip) {
      return res.json({
        success: false,
        error: 'This doesn\'t appear to be a movie or TV clip. Try a URL from a scene, trailer, or film/show-related content.',
        remaining: rateCheck.remaining
      });
    }

    // ── Step 4: Return clean response to frontend ─────────────────────────────
    return res.json({
      success: true,
      result: {
        movieName:  result.movieName   || 'Unknown',
        type:       result.type        || 'Movie',
        year:       result.year        || null,
        confidence: result.confidence  || 'Low',
        reasoning:  result.reasoning   || '',
        director:   result.director    || null,
        cast:       result.notablecast || [],
        genres:     result.genres      || [],
      },
      metadata: {
        platform:    metadata.platform,
        title:       metadata.title,
        description: metadata.description,
        method:      metadata.method
      },
      remaining: devMode ? 'unlimited (dev)' : rateCheck.remaining
    });

  } catch (error) {
    console.error('[analyze] Unexpected error:', error.message);
    return res.status(500).json({
      success: false,
      error: 'Something went wrong on our end. Please try again in a moment.'
    });
  }
});

module.exports = router;
