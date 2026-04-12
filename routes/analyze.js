const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');
const { fetchUrlMetadata } = require('../utils/webSearch');
const { getVideoThumbnail, isVisualAnalysisSupported } = require('../utils/frameExtract');
const { verifyFirebaseToken } = require('../middleware/auth');
const { checkPremium } = require('../middleware/premium');

const router = express.Router();

// ─── Build prompt from metadata ─────────────────────────────────────────────
function buildTextPrompt(metadata) {
  const lines = [
    `URL: ${metadata.url}`,
    metadata.platform ? `Platform: ${metadata.platform}` : null,
    metadata.title ? `Video Title: ${metadata.title}` : null,
    metadata.description ? `Description: ${metadata.description}` : null,
    metadata.authorName ? `Channel/Posted by: ${metadata.authorName}` : null,
  ].filter(Boolean).join('\n');

  return `
You are Clipscene, an expert film and TV identification assistant.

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

// ─── Build vision prompt for image analysis ─────────────────────────────────
function buildVisionPrompt() {
  return `This is a frame from a video clip. Identify what movie, TV show, or animated series this scene is from.

Look for:
- Recognizable actors or characters
- Distinctive visual style or cinematography
- Sets, locations, or props that identify the production
- Costumes or makeup that indicate the film/show

Respond ONLY with valid JSON:
{
  "movieName": "Full Title",
  "type": "Movie | TV Show | Animated Series",
  "year": "YYYY",
  "confidence": "High | Medium | Low",
  "reasoning": "What visual cues identified this?",
  "director": "Director name or null",
  "notablecast": ["Actor 1", "Actor 2"],
  "genres": ["Genre 1", "Genre 2"],
  "isMovieClip": true
}`;
}

// ─── Analyze with Claude text-only ──────────────────────────────────────────
async function analyzeWithClaudeText(metadata) {
  const anthropic = new Anthropic({
    apiKey: process.env.CLAUDE_API_KEY
  });

  const message = await anthropic.messages.create({
    model: 'claude-3-haiku-20240307', // Updated model name
    max_tokens: 700,
    messages: [
      { role: 'user', content: buildTextPrompt(metadata) }
    ]
  });

  const text = message.content[0].text.trim();
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    return JSON.parse(jsonMatch[0]);
  }
  throw new Error('Invalid JSON response from Claude');
}

// ─── Analyze with Claude Vision (for low-confidence cases) ──────────────────
async function analyzeWithClaudeVision(imageBase64, metadata) {
  const anthropic = new Anthropic({
    apiKey: process.env.CLAUDE_API_KEY
  });

  const message = await anthropic.messages.create({
    model: 'claude-3-sonnet-20240229', // Vision-capable model
    max_tokens: 1024,
    messages: [{
      role: 'user',
      content: [
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: imageBase64.mediaType || 'image/jpeg',
            data: imageBase64.data
          }
        },
        {
          type: 'text',
          text: buildVisionPrompt()
        }
      ]
    }]
  });

  const text = message.content[0].text.trim();
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    return JSON.parse(jsonMatch[0]);
  }
  throw new Error('Invalid JSON response from Claude Vision');
}

// ─── Route: POST /api/analyze ───────────────────────────────────────────────
router.post('/', verifyFirebaseToken, checkPremium, async (req, res) => {
  const { url } = req.body;

  if (!url || typeof url !== 'string' || !url.startsWith('http')) {
    return res.status(400).json({
      success: false,
      error: 'A valid URL is required.'
    });
  }

  // ── Check rate limit (server-side) ─────────────────────────────────────────
  if (!req.isPremium) {
    const user = req.userRecord;
    if (user.isLimitExceeded()) {
      return res.status(429).json({
        success: false,
        error: 'Daily limit reached. Upgrade to Premium for unlimited searches.',
        remaining: 0,
        isPremium: false
      });
    }
  }

  try {
    // ── Step 1: Fetch metadata ────────────────────────────────────────────────
    console.log(`[analyze] Processing URL: ${url}`);
    const metadata = await fetchUrlMetadata(url);

    if (!metadata.title && !metadata.description) {
      return res.status(422).json({
        success: false,
        error: 'Could not extract any information from that URL. The platform may be blocking requests, or the link may be private or expired.'
      });
    }

    console.log(`[analyze] Metadata — title: "${metadata.title}" | platform: ${metadata.platform}`);

    // ── Step 2: Try text-based analysis first ────────────────────────────────
    let result = await analyzeWithClaudeText(metadata);
    let analysisMethod = 'text';

    // ── Step 3: If low confidence, try visual analysis ───────────────────────
    if (result.confidence === 'Low' && isVisualAnalysisSupported(url)) {
      console.log('[analyze] Low confidence, attempting visual analysis...');

      try {
        const thumbnail = await getVideoThumbnail(url);
        if (thumbnail) {
          const visionResult = await analyzeWithClaudeVision(thumbnail, metadata);

          // Use vision result if it's better
          if (visionResult.confidence !== 'Low' || visionResult.isMovieClip) {
            result = visionResult;
            analysisMethod = 'vision';
            console.log('[analyze] Visual analysis succeeded');
          }
        }
      } catch (visionErr) {
        console.error('[analyze] Visual analysis failed:', visionErr.message);
        // Continue with text result
      }
    }

    // ── Step 4: Handle non-movie content ─────────────────────────────────────
    if (!result.isMovieClip) {
      return res.json({
        success: false,
        error: "This doesn't appear to be a movie or TV clip. Try a URL from a scene, trailer, or film/show-related content.",
        remaining: req.isPremium ? 'unlimited' : (3 - req.userRecord.searchesToday),
        isPremium: req.isPremium
      });
    }

    // ── Step 5: Increment search count ───────────────────────────────────────
    const searchCount = await req.userRecord.incrementSearch({
      movieName: result.movieName,
      year: result.year
    });

    // ── Step 6: Return response ──────────────────────────────────────────────
    return res.json({
      success: true,
      result: {
        movieName: result.movieName || 'Unknown',
        type: result.type || 'Movie',
        year: result.year || null,
        confidence: result.confidence || 'Low',
        reasoning: result.reasoning || '',
        director: result.director || null,
        cast: result.notablecast || [],
        genres: result.genres || [],
      },
      metadata: {
        platform: metadata.platform,
        title: metadata.title,
        description: metadata.description,
        method: analysisMethod
      },
      remaining: req.isPremium ? 'unlimited' : Math.max(0, 3 - searchCount),
      isPremium: req.isPremium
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
