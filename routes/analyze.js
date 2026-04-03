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

// ─── Build a rich prompt from metadata ──────────────────────────────────────
function buildPrompt(metadata) {
  const lines = [
    `URL: ${metadata.url}`,
    metadata.platform ? `Platform: ${metadata.platform}` : null,
    metadata.title    ? `Title: ${metadata.title}` : null,
    metadata.description ? `Description: ${metadata.description}` : null,
    metadata.authorName  ? `Posted by: ${metadata.authorName}` : null,
  ].filter(Boolean).join('\n');

  return `
You are CinemaTrace, an expert movie identification assistant.

A user has pasted a clip URL from a social media platform. Using the metadata extracted from that URL, your job is to identify which movie the clip is from.

Here is the metadata extracted from the URL:
${lines}

Instructions:
- Analyze the title, description, and any other context carefully.
- Look for movie names, character names, actor names, famous quotes, or scene descriptions.
- If the title or description explicitly names a movie, use that.
- If it's ambiguous, make your best inference and set confidence to "Low" or "Medium".
- If this is clearly NOT a movie clip (e.g. it's a news clip, a vlog, a sports clip), set isMovieClip to false.

Respond ONLY with valid JSON in exactly this format, no extra text:
{
  "movieName": "Full Movie Title",
  "year": "YYYY",
  "confidence": "High | Medium | Low",
  "reasoning": "One or two sentences explaining why you identified this movie.",
  "director": "Director name if known, else null",
  "notablecast": ["Actor 1", "Actor 2"],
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

  // Rate limit check
  const clientIP = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip || 'unknown';
  const rateCheck = checkRateLimit(clientIP);

  if (!rateCheck.allowed) {
    return res.status(429).json({
      success: false,
      error: 'Daily limit reached. Upgrade to Premium for unlimited searches.',
      remaining: 0
    });
  }

  try {
    // ── Step 1: Fetch real metadata from the URL ─────────────────────────────
    console.log(`[analyze] Processing URL: ${url}`);
    const metadata = await fetchUrlMetadata(url);

    if (!metadata.title && !metadata.description) {
      return res.status(422).json({
        success: false,
        error: 'Could not extract any information from that URL. The platform may be blocking requests, or the link may be private/expired.'
      });
    }

    // ── Step 2: Send enriched metadata to Claude ─────────────────────────────
    const anthropic = new Anthropic({
      apiKey: process.env.CLAUDE_API_KEY
    });

    const message = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001', // Fast + cheap — perfect for this use case
      max_tokens: 600,
      messages: [
        { role: 'user', content: buildPrompt(metadata) }
      ]
    });

    // ── Step 3: Parse Claude's JSON response ─────────────────────────────────
    let result = null;
    try {
      const text = message.content[0].text.trim();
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
        error: 'This doesn\'t appear to be a movie clip. Try a URL from a movie scene, trailer, or film-related content.',
        remaining: rateCheck.remaining
      });
    }

    // ── Step 4: Return clean response to frontend ─────────────────────────────
    return res.json({
      success: true,
      result: {
        movieName:   result.movieName   || 'Unknown',
        year:        result.year        || null,
        confidence:  result.confidence  || 'Low',
        reasoning:   result.reasoning   || '',
        director:    result.director    || null,
        cast:        result.notablecast || [],
        genres:      result.genres      || [],
      },
      metadata: {
        platform:    metadata.platform,
        title:       metadata.title,
        description: metadata.description,
        method:      metadata.method
      },
      remaining: rateCheck.remaining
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
