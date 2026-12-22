const express = require('express');
const { fetchUrlMetadata } = require('../utils/webSearch');
const { getVideoThumbnail, isVisualAnalysisSupported } = require('../utils/frameExtract');
const { analyzeText, analyzeVision } = require('../utils/ai');
const { rateLimit } = require('../middleware/rateLimit');

const router = express.Router();

// ─── POST /api/analyze ──────────────────────────────────────────────────────
router.post('/', rateLimit, async (req, res) => {
  const { url } = req.body || {};

  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    return res.status(400).json({
      success: false,
      error: 'A valid URL is required.'
    });
  }

  try {
    console.log(`[analyze] Processing URL: ${url}`);
    const metadata = await fetchUrlMetadata(url);

    if (!metadata.title && !metadata.description) {
      return res.status(422).json({
        success: false,
        error: 'Could not extract any information from that URL. The platform may be blocking requests, or the link may be private or expired.'
      });
    }

    console.log(`[analyze] Metadata - title: "${metadata.title}" | platform: ${metadata.platform}`);

    let result = null;
    let analysisMethod = 'text';
    let textError = null;

    try {
      result = await analyzeText(metadata);
    } catch (err) {
      if (err.code === 'AI_NOT_CONFIGURED') throw err;
      textError = err;
      console.error('[analyze] Text analysis failed:', err.message);
    }

    if ((!result || result.confidence === 'Low') && isVisualAnalysisSupported(url)) {
      console.log('[analyze] Low confidence, attempting visual analysis...');
      try {
        const thumbnail = await getVideoThumbnail(url);
        if (thumbnail) {
          const visionResult = await analyzeVision(thumbnail, metadata);
          if (!result || visionResult.confidence !== 'Low' || visionResult.isMovieClip) {
            result = visionResult;
            analysisMethod = 'vision';
            console.log('[analyze] Visual analysis succeeded');
          }
        }
      } catch (visionErr) {
        if (visionErr.code === 'AI_NOT_CONFIGURED') throw visionErr;
        console.error('[analyze] Visual analysis failed:', visionErr.message);
      }
    }

    if (!result) {
      if (textError) throw textError;
      throw new Error('All AI analysis attempts failed');
    }

    const remaining = await req.registerSearch(
      result.isMovieClip ? { movieName: result.movieName, year: result.year } : null
    );

    if (!result.isMovieClip) {
      return res.json({
        success: false,
        error: "This doesn't appear to be a movie or TV clip. Try a URL from a scene, trailer, or film/show-related content.",
        remaining,
        limit: req.rateLimit.limit
      });
    }

    const cast = (result.notablecast || result.cast || []).map(entry =>
      typeof entry === 'string' ? { name: entry, role: 'Cast' } : entry
    );

    const director = typeof result.director === 'string'
      ? { name: result.director, filmography: [] }
      : (result.director || null);

    return res.json({
      success: true,
      result: {
        movieName: result.movieName || 'Unknown',
        type: result.type || 'Movie',
        year: result.year || null,
        confidence: result.confidence || 'Low',
        reasoning: result.reasoning || '',
        summary: result.reasoning || '',
        director,
        cast,
        genres: result.genres || [],
        tags: result.genres || []
      },
      metadata: {
        platform: metadata.platform,
        title: metadata.title,
        description: metadata.description,
        method: analysisMethod
      },
      remaining,
      limit: req.rateLimit.limit
    });

  } catch (error) {
    if (error.code === 'AI_NOT_CONFIGURED') {
      console.error('[analyze] AI provider not configured');
      return res.status(503).json({
        success: false,
        error: 'The AI provider is not configured. Set NVIDIA_API_KEY in the environment.'
      });
    }
    if (error.code === 'AI_UPSTREAM') {
      console.error('[analyze] AI provider error:', error.message);
      return res.status(502).json({
        success: false,
        error: 'The AI provider is unavailable right now. Please try again in a moment.'
      });
    }
    console.error('[analyze] Unexpected error:', error.message);
    return res.status(500).json({
      success: false,
      error: 'Something went wrong on our end. Please try again in a moment.'
    });
  }
});

module.exports = router;
