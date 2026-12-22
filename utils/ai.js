const axios = require('axios');

// NVIDIA NIM exposes an OpenAI-compatible Chat Completions API.
// Get an API key at https://build.nvidia.com (Developer > API Keys).
const BASE_URL = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '');
const TEXT_MODEL = process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-lightning-30b-a3b';
const VISION_MODEL = process.env.NVIDIA_VISION_MODEL || 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
const TIMEOUT_MS = parseInt(process.env.NVIDIA_TIMEOUT_MS || '90000', 10);
const TEXT_MAX_TOKENS = parseInt(process.env.NVIDIA_MAX_TOKENS || '2048', 10);
const VISION_MAX_TOKENS = parseInt(process.env.NVIDIA_VISION_MAX_TOKENS || '1536', 10);

function isConfigured() {
  return Boolean(process.env.NVIDIA_API_KEY);
}

// ─── Prompts ────────────────────────────────────────────────────────────────
function buildTextPrompt(metadata) {
  const lines = [
    `URL: ${metadata.url}`,
    metadata.platform ? `Platform: ${metadata.platform}` : null,
    metadata.title ? `Video Title: ${metadata.title}` : null,
    metadata.description ? `Description: ${String(metadata.description).slice(0, 2000)}` : null,
    metadata.authorName ? `Channel/Posted by: ${metadata.authorName}` : null,
    metadata.comments?.relevantComments?.length
      ? `Comments mentioning the source: ${metadata.comments.relevantComments.join(' | ')}`
      : null
  ].filter(Boolean).join('\n');

  return `
You are ClipTrace, an expert film and TV identification assistant.

A user pasted a clip URL from a social media platform. Using the metadata extracted from that URL, identify which movie OR TV show / animated series the clip is from.

Metadata extracted from the URL:
${lines}

Instructions:
- This could be a MOVIE, a TV SHOW, or an ANIMATED SERIES - identify whichever it is.
- Video titles on YouTube often follow patterns like:
    "Show Name - Episode/Scene Description"
    "Movie Name | Funny Moments"
    "Character Name being funny for X minutes"
  Extract the actual show or movie name from these patterns.
- Well known animated series count - e.g. "The Amazing World of Gumball", "Avatar: The Last Airbender", "Rick and Morty" are all valid identifications.
- If the title or description explicitly names the show/movie, use that - set confidence to "High".
- If you can infer it from character names, quotes, or context, set confidence to "Medium".
- If you genuinely cannot identify it at all, still return your best guess with confidence "Low" and isMovieClip: true - do NOT give up just because it's ambiguous.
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

// ─── Chat helper ────────────────────────────────────────────────────────────
async function chat(messages, model, maxTokens) {
  if (!isConfigured()) {
    const err = new Error('AI provider is not configured (NVIDIA_API_KEY missing)');
    err.code = 'AI_NOT_CONFIGURED';
    throw err;
  }

  try {
    const response = await axios.post(
      `${BASE_URL}/chat/completions`,
      {
        model,
        messages,
        temperature: 0.2,
        top_p: 0.7,
        max_tokens: maxTokens,
        stream: false
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        timeout: TIMEOUT_MS
      }
    );

    const message = response.data?.choices?.[0]?.message || {};
    const content = message.content || '';
    const reasoning = message.reasoning_content || '';
    if (!content && !reasoning) throw new Error('Empty response from AI provider');
    return { content, reasoning };
  } catch (err) {
    if (err.code === 'AI_NOT_CONFIGURED') throw err;
    const status = err.response?.status;
    const detail = err.response?.data?.error?.message || err.response?.data?.detail || err.message;
    const wrapped = new Error(`AI provider error${status ? ` (${status})` : ''}: ${detail}`);
    wrapped.code = 'AI_UPSTREAM';
    wrapped.status = status;
    throw wrapped;
  }
}

function invalidJson() {
  const err = new Error('The AI provider returned a response that could not be parsed as JSON');
  err.code = 'AI_UPSTREAM';
  return err;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Extract the first parseable JSON object from a model reply (handles reasoning
// preamble, ```json fences, and replies that arrive double-encoded as a string).
function extractJson(text) {
  const raw = String(text || '').trim();
  if (!raw) throw invalidJson();
  const cleaned = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (_) {}
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch (_) {}
  }
  if (isPlainObject(parsed)) return parsed;

  for (let start = cleaned.lastIndexOf('{'); start >= 0; start = cleaned.lastIndexOf('{', start - 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          let candidate;
          try {
            candidate = JSON.parse(cleaned.slice(start, i + 1));
          } catch (_) {}
          if (typeof candidate === 'string') {
            try { candidate = JSON.parse(candidate); } catch (_) {}
          }
          if (isPlainObject(candidate)) return candidate;
          break;
        }
      }
    }
  }
  throw invalidJson();
}

async function parseReply(reply) {
  const text = reply.content || reply.reasoning || '';
  try {
    return extractJson(text);
  } catch (err) {
    err.rawReply = text.slice(0, 600);
    throw err;
  }
}

async function analyzeText(metadata) {
  const reply = await chat(
    [{ role: 'user', content: buildTextPrompt(metadata) }],
    TEXT_MODEL,
    TEXT_MAX_TOKENS
  );
  return parseReply(reply);
}

async function analyzeVision(image) {
  const dataUrl = `data:${image.mediaType || 'image/jpeg'};base64,${image.data}`;
  const messages = [{
    role: 'user',
    content: [
      { type: 'text', text: buildVisionPrompt() },
      { type: 'image_url', image_url: { url: dataUrl } }
    ]
  }];
  const reply = await chat(messages, VISION_MODEL, VISION_MAX_TOKENS);
  return parseReply(reply);
}

module.exports = {
  analyzeText,
  analyzeVision,
  isConfigured,
  TEXT_MODEL,
  VISION_MODEL
};
