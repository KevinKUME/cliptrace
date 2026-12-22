const express = require('express');
const { fetchUrlMetadata } = require('../utils/webSearch');
const {
  analyzeText,
  analyzeTextWithTranscript,
  analyzeVision,
  analyzeVisionFrames,
  analyzeVideo,
  transcribeAudio
} = require('../utils/ai');
const {
  downloadClip,
  extractFramesAndAudio,
  cleanupClip,
  isClipSupported
} = require('../utils/clipMedia');
const { verifyIdentification } = require('../utils/scrapers');
const cache = require('../utils/cache');
const budget = require('../utils/budget');
const { rateLimit } = require('../middleware/rateLimit');

const router = express.Router();

const CONFIDENCE_RANK = { High: 3, Medium: 2, Low: 1 };

function scoreResult(result) {
  if (!result) return -1;
  let score = CONFIDENCE_RANK[result.confidence] || 1;
  if (result.isMovieClip) score += 3;
  if (result.movieName && !/unknown/i.test(String(result.movieName))) score += 1;
  return score;
}

function pickBest(candidates) {
  let best = null;
  for (const candidate of candidates) {
    if (!candidate || !candidate.result) continue;
    if (!best || scoreResult(candidate.result) > scoreResult(best.result)) {
      best = candidate;
    }
  }
  return best;
}

function buildResponse(result, metadata, remaining, limit) {
  const cast = (result.notablecast || result.cast || []).map(entry =>
    typeof entry === 'string' ? { name: entry, role: 'Cast' } : entry
  );

  const director = typeof result.director === 'string'
    ? { name: result.director, filmography: [] }
    : (result.director || null);

  return {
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
      method: metadata.method,
      verified: Boolean(metadata.verified),
      sources: metadata.sources || [],
      clip: metadata.clip || null
    },
    remaining,
    limit
  };
}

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
    // Cached identifications skip all network/AI work (still counts against the per-IP cap).
    const cached = cache.get(url);
    if (cached && cached.result) {
      console.log(`[analyze] Cache hit for ${url}`);
      const remaining = await req.registerSearch(
        cached.result.isMovieClip ? { movieName: cached.result.movieName, year: cached.result.year } : null
      );
      if (!cached.result.isMovieClip) {
        return res.json({
          success: false,
          error: "This doesn't appear to be a movie or TV clip. Try a URL from a scene, trailer, or film/show-related content.",
          remaining,
          limit: req.rateLimit.limit
        });
      }
      return res.json(buildResponse(cached.result, cached.metadata || {}, remaining, req.rateLimit.limit));
    }

    console.log(`[analyze] Processing URL: ${url}`);
    const metadata = await fetchUrlMetadata(url);

    const hasMetadata = Boolean(metadata.title || metadata.description);
    const clipSupported = isClipSupported(url);

    if (!hasMetadata && !clipSupported) {
      return res.status(422).json({
        success: false,
        error: 'Could not extract any information from that URL. The platform may be blocking requests, or the link may be private or expired.'
      });
    }

    console.log(`[analyze] Metadata - title: "${metadata.title}" | platform: ${metadata.platform} | clipSupported: ${clipSupported}`);

    const errors = [];
    const candidates = [];
    let textResult = null;

    if (hasMetadata) {
      try {
        textResult = await analyzeText(metadata);
        candidates.push({ result: textResult, method: 'text' });
      } catch (err) {
        if (err.code === 'AI_BUDGET' || err.code === 'AI_NOT_CONFIGURED') throw err;
        errors.push(err);
        console.error('[analyze] Text analysis failed:', err.message);
      }
    }

    const textIsStrong = textResult && (
      (textResult.isMovieClip && textResult.confidence === 'High') ||
      (!textResult.isMovieClip && textResult.confidence !== 'Low')
    );
    const shouldTryClip = clipSupported && !textIsStrong && budget.canSpend(1);

    let clipInfo = null;

    if (shouldTryClip) {
      console.log('[analyze] Metadata not decisive, attempting clip analysis (video + audio)...');
      let clip = null;
      try {
        clip = await downloadClip(url);
        if (clip) {
          clipInfo = { duration: clip.duration ? Math.round(clip.duration) : null, sizeKB: Math.round(clip.sizeBytes / 1024) };
          console.log(`[analyze] Clip downloaded (${clipInfo.sizeKB}KB, ${clipInfo.duration}s)`);

          let videoResult = null;
          try {
            videoResult = await analyzeVideo({ buffer: clip.buffer, mimeType: clip.mimeType, metadata });
            if (videoResult && videoResult.movieName) {
              candidates.push({ result: videoResult, method: 'clip' });
              console.log(`[analyze] Clip analysis: "${videoResult.movieName}" (${videoResult.confidence})`);
            }
          } catch (err) {
            if (err.code === 'AI_BUDGET' || err.code === 'AI_NOT_CONFIGURED') throw err;
            errors.push(err);
            console.error('[analyze] Video analysis failed:', err.message);
          }

          const videoIsDecisive = videoResult && videoResult.isMovieClip && videoResult.confidence === 'High';
          if (!videoIsDecisive && budget.canSpend(1)) {
            console.log('[analyze] Running frames + transcript fallback...');
            let media = { frames: [], audioBuffer: null };
            try {
              media = await extractFramesAndAudio(clip);
            } catch (err) {
              console.warn('[analyze] Media extraction failed:', err.message);
            }

            if (media.frames.length) {
              try {
                const frameResult = await analyzeVisionFrames(media.frames, metadata);
                if (frameResult && frameResult.movieName) {
                  candidates.push({ result: frameResult, method: 'frames' });
                  console.log(`[analyze] Frame analysis: "${frameResult.movieName}" (${frameResult.confidence})`);
                }
              } catch (err) {
                if (err.code === 'AI_BUDGET') throw err;
                console.warn('[analyze] Frame analysis failed:', err.message);
              }
            }

            if (media.audioBuffer && budget.canSpend(1)) {
              try {
                const transcript = await transcribeAudio(media.audioBuffer);
                if (transcript) {
                  console.log(`[analyze] Transcript: "${transcript.slice(0, 160)}"`);
                  if (budget.canSpend(1)) {
                    try {
                      const transcriptResult = await analyzeTextWithTranscript(metadata, transcript);
                      if (transcriptResult && transcriptResult.movieName) {
                        candidates.push({ result: transcriptResult, method: 'transcript' });
                        console.log(`[analyze] Transcript analysis: "${transcriptResult.movieName}" (${transcriptResult.confidence})`);
                      }
                    } catch (err) {
                      if (err.code === 'AI_BUDGET') throw err;
                      console.warn('[analyze] Transcript analysis failed:', err.message);
                    }
                  }
                }
              } catch (err) {
                if (err.code === 'AI_BUDGET') throw err;
                console.warn('[analyze] Transcription failed:', err.message);
              }
            }
          }
        }
      } catch (err) {
        if (err.code === 'AI_BUDGET' || err.code === 'AI_NOT_CONFIGURED') throw err;
        errors.push(err);
        console.error('[analyze] Clip pipeline failed:', err.message);
      } finally {
        cleanupClip(clip);
      }
    }

    const best = pickBest(candidates);
    if (!best) {
      if (errors.length) throw errors[0];
      throw new Error('All AI analysis attempts failed');
    }

    const result = best.result;
    let analysisMethod = best.method;

    // Cross-check against public film databases (IMDb suggestions + Wikipedia).
    let verification = null;
    if (result.isMovieClip && result.movieName && !/unknown/i.test(String(result.movieName))) {
      try {
        verification = await verifyIdentification(result);
        if (verification) {
          if (verification.verified) {
            if (verification.title) result.movieName = verification.title;
            if (verification.year && (!result.year || result.year === 'null')) result.year = verification.year;
            if (result.confidence === 'Low') result.confidence = 'Medium';
            else if (result.confidence === 'Medium' && verification.imdb?.strong) result.confidence = 'High';
            result.reasoning = `${result.reasoning || ''}${result.reasoning ? ' ' : ''}Cross-checked against ${verification.sources.map(s => s.name).join(' and ')}.`.trim();
          }
          console.log(`[analyze] Verification: ${verification.verified ? 'verified' : 'not confirmed'} (${verification.sources.map(s => s.name).join(', ') || 'no sources'})`);
        }
      } catch (err) {
        console.warn('[analyze] Verification failed:', err.message);
      }
    }

    const responseMetadata = {
      platform: metadata.platform,
      title: metadata.title,
      description: metadata.description,
      method: analysisMethod,
      verified: Boolean(verification?.verified),
      sources: verification?.sources || [],
      clip: clipInfo
    };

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

    if (budget.remaining() >= 0) {
      cache.set(url, { result, metadata: responseMetadata });
    }

    return res.json(buildResponse(result, responseMetadata, remaining, req.rateLimit.limit));

  } catch (error) {
    if (error.code === 'AI_NOT_CONFIGURED') {
      console.error('[analyze] AI provider not configured');
      return res.status(503).json({
        success: false,
        error: 'The AI provider is not configured. Set an AI provider key in the environment.'
      });
    }
    if (error.code === 'AI_BUDGET') {
      console.error('[analyze] Daily AI budget reached');
      return res.status(503).json({
        success: false,
        error: 'The free AI budget for today is used up. Please try again tomorrow.'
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
