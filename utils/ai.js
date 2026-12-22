const axios = require('axios');
const budget = require('./budget');

// ─── Provider configuration ─────────────────────────────────────────────────
const NVIDIA_BASE_URL = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '');
const NVIDIA_TEXT_MODEL = process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-lightning-30b-a3b';
const NVIDIA_VISION_MODEL = process.env.NVIDIA_VISION_MODEL || 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
const NVIDIA_TIMEOUT_MS = parseInt(process.env.NVIDIA_TIMEOUT_MS || '90000', 10);
const TEXT_MAX_TOKENS = parseInt(process.env.NVIDIA_MAX_TOKENS || '4096', 10);
const VISION_MAX_TOKENS = parseInt(process.env.NVIDIA_VISION_MAX_TOKENS || '1536', 10);

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const GEMINI_TIMEOUT_MS = parseInt(process.env.GEMINI_TIMEOUT_MS || '120000', 10);
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_TRANSCRIBE_MODEL = process.env.GROQ_TRANSCRIBE_MODEL || 'whisper-large-v3-turbo';
const GROQ_BASE_URL = (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'nvidia/nemotron-3.5-super-vl:free';
const OPENROUTER_BASE_URL = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');

function keys(name) {
  return String(process.env[name] || '')
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);
}

function isConfigured() {
  return Boolean(
    keys('NVIDIA_API_KEY').length ||
    keys('GEMINI_API_KEY').length ||
    keys('GROQ_API_KEY').length ||
    keys('OPENROUTER_API_KEY').length
  );
}

function notConfigured(what) {
  const err = new Error(`AI provider is not configured (${what} missing)`);
  err.code = 'AI_NOT_CONFIGURED';
  return err;
}

function upstreamError(label, err) {
  const status = err.response?.status;
  const detail = err.response?.data?.error?.message ||
    err.response?.data?.message ||
    (typeof err.response?.data === 'string' ? err.response.data.slice(0, 200) : null) ||
    err.message;
  const wrapped = new Error(`${label} error${status ? ` (${status})` : ''}: ${detail}`);
  wrapped.code = 'AI_UPSTREAM';
  wrapped.status = status;
  return wrapped;
}

function isRetryableKeyError(err) {
  const status = err.response?.status;
  return !status || status === 401 || status === 403 || status === 429 || status >= 500;
}

// ─── Prompts ────────────────────────────────────────────────────────────────
function metadataLines(metadata) {
  return [
    metadata?.url ? `URL: ${metadata.url}` : null,
    metadata?.platform ? `Platform: ${metadata.platform}` : null,
    metadata?.title ? `Video Title: ${metadata.title}` : null,
    metadata?.description ? `Description: ${String(metadata.description).slice(0, 2000)}` : null,
    metadata?.authorName ? `Channel/Posted by: ${metadata.authorName}` : null,
    metadata?.comments?.relevantComments?.length
      ? `Comments mentioning the source: ${metadata.comments.relevantComments.join(' | ')}`
      : null
  ].filter(Boolean).join('\n');
}

const JSON_SCHEMA_BLOCK = `Respond ONLY with valid JSON, no extra text, no markdown:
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
}`;

function buildTextPrompt(metadata) {
  return `
You are ClipTrace, an expert film and TV identification assistant.

A user pasted a clip URL from a social media platform. Using the metadata extracted from that URL, identify which movie OR TV show / animated series the clip is from.

Metadata extracted from the URL:
${metadataLines(metadata)}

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
- If the metadata is only generic hashtags, captions, or unrelated text and does NOT name or imply a film/show, set confidence to "Low" and do NOT guess wildly.
- ONLY set isMovieClip to false if it is completely unrelated to any film or TV content (e.g. a cooking vlog, sports match, news broadcast).

${JSON_SCHEMA_BLOCK}
`.trim();
}

function buildTranscriptPrompt(metadata, transcript) {
  return `
You are ClipTrace, an expert film and TV identification assistant.

A user pasted a short video clip from a social media platform. The post metadata was not enough, so we transcribed the clip's audio. Identify which movie OR TV show / animated series the clip is from using the metadata and the transcript (dialogue, names, voices, music, quotes).

Metadata:
${metadataLines(metadata) || '(none)'}

Audio transcript:
${String(transcript || '').slice(0, 4000)}

Instructions:
- Use dialogue, character names, quotes, song lyrics, and any spoken title or names to identify the production.
- If the transcript names the movie/show or a famous quote from it, confidence "High".
- If you can only infer from context, confidence "Medium".
- If the transcript does not indicate any film/TV content (e.g. generic talking-head vlog), set isMovieClip to false and confidence "Low".
- Do not invent a title when there is no evidence.

${JSON_SCHEMA_BLOCK}
`.trim();
}

function buildVisionPrompt(metadata) {
  return `These are frames from a video clip. Identify what movie, TV show, or animated series this scene is from.

Metadata (may be empty or generic):
${metadataLines(metadata) || '(none)'}

Look for:
- Recognizable actors or characters
- Distinctive visual style or cinematography
- Sets, locations, or props that identify the production
- Costumes or makeup that indicate the film/show
- On-screen captions or title cards

If the frames show no film/TV content (e.g. a plain vlog, gameplay, sports), set isMovieClip to false and confidence "Low".

${JSON_SCHEMA_BLOCK}`;
}

function buildVideoPrompt(metadata) {
  return `
You are ClipTrace, an expert film and TV identification assistant.

Watch AND listen to this short video clip (both visuals and audio) and identify which movie OR TV show / animated series it is from. Use everything: actors' faces, voices, dialogue, character names, music, cinematography, costumes, sets, props, on-screen text or captions, and the post metadata below.

Post metadata (often generic on TikTok/Instagram - do not trust it blindly):
${metadataLines(metadata) || '(none)'}

Instructions:
- This could be a MOVIE, a TV SHOW, or an ANIMATED SERIES - identify whichever it is.
- Dialogue, character names, or a famous quote in the audio can be decisive - use them.
- If a movie/show title is explicitly visible or spoken in the clip, use it with confidence "High".
- If you recognize actors or the scene but are not certain of the exact title, give your best match with confidence "Medium".
- If the clip is genuinely unrelated to film/TV (e.g. a cooking vlog, sports match, news broadcast), set isMovieClip to false.
- Do NOT invent a title if the clip gives no film/TV evidence; return confidence "Low" and isMovieClip false when unsure it is fiction.

${JSON_SCHEMA_BLOCK}
`.trim();
}

// ─── JSON extraction ────────────────────────────────────────────────────────
function invalidJson() {
  const err = new Error('The AI provider returned a response that could not be parsed as JSON');
  err.code = 'AI_UPSTREAM';
  return err;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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

function parseReplyText(text) {
  try {
    return extractJson(text);
  } catch (err) {
    err.rawReply = String(text || '').slice(0, 600);
    throw err;
  }
}

function normalizeConfidence(value) {
  const v = String(value || '').toLowerCase();
  if (v === 'high') return 'High';
  if (v === 'medium' || v === 'med') return 'Medium';
  return 'Low';
}

function normalizeResult(obj) {
  const out = { ...obj };
  out.confidence = normalizeConfidence(out.confidence);
  out.type = out.type || 'Movie';
  if (out.year === undefined) out.year = null;
  if (out.year !== null) out.year = String(out.year);
  if (out.director && typeof out.director !== 'string') {
    out.director = out.director.name || null;
  }
  if (!Array.isArray(out.notablecast)) {
    out.notablecast = Array.isArray(out.cast) ? out.cast.map(c => typeof c === 'string' ? c : c?.name).filter(Boolean) : [];
  }
  if (!Array.isArray(out.genres)) out.genres = [];
  if (typeof out.isMovieClip !== 'boolean') {
    out.isMovieClip = Boolean(out.movieName && String(out.movieName).trim() && !/unknown/i.test(String(out.movieName)));
  }
  return out;
}

// ─── NVIDIA NIM (OpenAI-compatible) ─────────────────────────────────────────
async function nvidiaChat(messages, model, maxTokens) {
  const ks = keys('NVIDIA_API_KEY');
  if (!ks.length) throw notConfigured('NVIDIA_API_KEY');

  let lastErr;
  for (const key of ks) {
    budget.spend(1);
    try {
      const response = await axios.post(
        `${NVIDIA_BASE_URL}/chat/completions`,
        { model, messages, temperature: 0.2, top_p: 0.7, max_tokens: maxTokens, stream: false },
        {
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          timeout: NVIDIA_TIMEOUT_MS
        }
      );
      const message = response.data?.choices?.[0]?.message || {};
      const content = message.content || '';
      const reasoning = message.reasoning_content || '';
      if (!content && !reasoning) throw new Error('Empty response from AI provider');
      return content || reasoning;
    } catch (err) {
      lastErr = err;
      if (!isRetryableKeyError(err)) break;
    }
  }
  throw upstreamError('NVIDIA', lastErr);
}

// ─── Gemini ─────────────────────────────────────────────────────────────────
async function geminiGenerate(parts, { model = GEMINI_MODEL, maxTokens = 2048, timeoutMs = GEMINI_TIMEOUT_MS } = {}) {
  const ks = keys('GEMINI_API_KEY');
  if (!ks.length) throw notConfigured('GEMINI_API_KEY');

  let lastErr;
  for (const key of ks) {
    budget.spend(1);
    try {
      const res = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: maxTokens,
            responseMimeType: 'application/json'
          }
        },
        {
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          timeout: timeoutMs,
          maxBodyLength: 40 * 1024 * 1024,
          maxContentLength: 20 * 1024 * 1024
        }
      );
      const cand = res.data?.candidates?.[0];
      const outParts = cand?.content?.parts || [];
      const text = outParts.filter(p => !p.thought).map(p => p.text || '').join('').trim() ||
        outParts.map(p => p.text || '').join('').trim();
      if (!text) {
        const block = res.data?.promptFeedback?.blockReason || cand?.finishReason || 'empty response';
        throw new Error(`Gemini returned no text (${block})`);
      }
      return text;
    } catch (err) {
      lastErr = err;
      if (!isRetryableKeyError(err)) break;
    }
  }
  throw upstreamError('Gemini', lastErr);
}

// ─── Groq ───────────────────────────────────────────────────────────────────
async function groqChat(prompt, maxTokens = 2048) {
  const ks = keys('GROQ_API_KEY');
  if (!ks.length) throw notConfigured('GROQ_API_KEY');

  let lastErr;
  for (const key of ks) {
    budget.spend(1);
    try {
      const res = await axios.post(
        `${GROQ_BASE_URL}/chat/completions`,
        {
          model: GROQ_MODEL,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
          max_tokens: maxTokens
        },
        {
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          timeout: 60000
        }
      );
      const msg = res.data?.choices?.[0]?.message || {};
      const text = msg.content || msg.reasoning_content || '';
      if (!text) throw new Error('Empty response from Groq');
      return text;
    } catch (err) {
      lastErr = err;
      if (!isRetryableKeyError(err)) break;
    }
  }
  throw upstreamError('Groq', lastErr);
}

async function transcribeAudio(buffer, mimeType = 'audio/wav') {
  const ks = keys('GROQ_API_KEY');
  if (!ks.length) {
    console.warn('[ai] GROQ_API_KEY missing, cannot transcribe audio');
    return null;
  }
  for (const key of ks) {
    try {
      budget.spend(1);
      const form = new FormData();
      form.append('file', new Blob([buffer], { type: mimeType }), 'audio.wav');
      form.append('model', GROQ_TRANSCRIBE_MODEL);
      form.append('response_format', 'json');
      const res = await fetch(`${GROQ_BASE_URL}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
        signal: AbortSignal.timeout(90000)
      });
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 200);
        throw new Error(`Groq transcription error (${res.status}): ${detail}`);
      }
      const data = await res.json();
      const text = String(data.text || '').trim();
      if (text) return text;
    } catch (err) {
      if (err.code === 'AI_BUDGET') throw err;
      console.warn('[ai] Groq transcription failed:', err.message);
    }
  }
  return null;
}

// ─── OpenRouter ─────────────────────────────────────────────────────────────
async function openrouterChat(messages, maxTokens = 2048) {
  const ks = keys('OPENROUTER_API_KEY');
  if (!ks.length) throw notConfigured('OPENROUTER_API_KEY');

  let lastErr;
  for (const key of ks) {
    budget.spend(1);
    try {
      const res = await axios.post(
        `${OPENROUTER_BASE_URL}/chat/completions`,
        {
          model: OPENROUTER_MODEL,
          messages,
          temperature: 0.2,
          max_tokens: maxTokens
        },
        {
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://cliptrace.pointwoebegone.com',
            'X-Title': 'ClipTrace'
          },
          timeout: 90000,
          maxBodyLength: 30 * 1024 * 1024
        }
      );
      const msg = res.data?.choices?.[0]?.message || {};
      const text = msg.content || msg.reasoning_content || '';
      if (!text) throw new Error('Empty response from OpenRouter');
      return text;
    } catch (err) {
      lastErr = err;
      if (!isRetryableKeyError(err)) break;
    }
  }
  throw upstreamError('OpenRouter', lastErr);
}

// ─── Provider chain runner ──────────────────────────────────────────────────
async function runChain(chain) {
  let lastErr = null;
  for (const step of chain) {
    try {
      const text = await step.run();
      if (!text) continue;
      const parsed = parseReplyText(text);
      if (parsed) {
        console.log(`[ai] ${step.name} succeeded`);
        return normalizeResult(parsed);
      }
    } catch (err) {
      if (err.code === 'AI_BUDGET') throw err;
      if (err.code === 'AI_NOT_CONFIGURED') continue;
      lastErr = err;
      console.warn(`[ai] ${step.name} failed:`, err.message);
    }
  }
  if (lastErr) throw lastErr;
  throw notConfigured('no AI providers');
}

// ─── Public analyzers ───────────────────────────────────────────────────────
async function analyzeText(metadata) {
  const prompt = buildTextPrompt(metadata);
  return runChain([
    {
      name: 'nvidia-text',
      run: () => nvidiaChat([{ role: 'user', content: prompt }], NVIDIA_TEXT_MODEL, TEXT_MAX_TOKENS)
    },
    {
      name: 'gemini-text',
      run: () => geminiGenerate([{ text: prompt }], { model: GEMINI_MODEL, maxTokens: 2048 })
    },
    {
      name: 'groq-text',
      run: () => groqChat(prompt, 2048)
    },
    {
      name: 'openrouter-text',
      run: () => openrouterChat([{ role: 'user', content: prompt }], 2048)
    }
  ]);
}

async function analyzeTextWithTranscript(metadata, transcript) {
  const prompt = buildTranscriptPrompt(metadata, transcript);
  return runChain([
    {
      name: 'gemini-transcript',
      run: () => geminiGenerate([{ text: prompt }], { model: GEMINI_MODEL, maxTokens: 2048 })
    },
    {
      name: 'nvidia-transcript',
      run: () => nvidiaChat([{ role: 'user', content: prompt }], NVIDIA_TEXT_MODEL, TEXT_MAX_TOKENS)
    },
    {
      name: 'groq-transcript',
      run: () => groqChat(prompt, 2048)
    }
  ]);
}

async function analyzeVision(image, metadata) {
  const prompt = buildVisionPrompt(metadata);
  const dataUrl = `data:${image.mediaType || 'image/jpeg'};base64,${image.data}`;
  return runChain([
    {
      name: 'gemini-vision',
      run: () => geminiGenerate([
        { text: prompt },
        { inline_data: { mime_type: image.mediaType || 'image/jpeg', data: image.data } }
      ], { model: GEMINI_MODEL, maxTokens: VISION_MAX_TOKENS })
    },
    {
      name: 'openrouter-vision',
      run: () => openrouterChat([{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl } }
        ]
      }], VISION_MAX_TOKENS)
    },
    {
      name: 'nvidia-vision',
      run: () => nvidiaChat([{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl } }
        ]
      }], NVIDIA_VISION_MODEL, VISION_MAX_TOKENS)
    }
  ]);
}

async function analyzeVisionFrames(frames, metadata) {
  if (!frames || !frames.length) throw new Error('No frames to analyze');
  const prompt = buildVisionPrompt(metadata);
  const geminiParts = [{ text: prompt }, ...frames.map(f => ({
    inline_data: { mime_type: f.mediaType || 'image/jpeg', data: f.data }
  }))];
  const openrouterContent = [
    { type: 'text', text: prompt },
    ...frames.slice(0, 3).map(f => ({
      type: 'image_url',
      image_url: { url: `data:${f.mediaType || 'image/jpeg'};base64,${f.data}` }
    }))
  ];
  return runChain([
    {
      name: 'gemini-frames',
      run: () => geminiGenerate(geminiParts, { model: GEMINI_MODEL, maxTokens: VISION_MAX_TOKENS })
    },
    {
      name: 'openrouter-frames',
      run: () => openrouterChat([{ role: 'user', content: openrouterContent }], VISION_MAX_TOKENS)
    }
  ]);
}

async function analyzeVideo({ buffer, mimeType, metadata }) {
  if (!buffer || !buffer.length) throw new Error('Empty clip buffer');
  const ks = keys('GEMINI_API_KEY');
  if (!ks.length) throw notConfigured('GEMINI_API_KEY');
  const prompt = buildVideoPrompt(metadata);
  const parts = [
    { text: prompt },
    { inline_data: { mime_type: mimeType || 'video/mp4', data: buffer.toString('base64') } }
  ];
  let lastErr = null;
  for (const key of ks) {
    budget.spend(1);
    try {
      const res = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`,
        {
          contents: [{ role: 'user', parts }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 2048, responseMimeType: 'application/json' }
        },
        {
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          timeout: GEMINI_TIMEOUT_MS,
          maxBodyLength: 40 * 1024 * 1024,
          maxContentLength: 20 * 1024 * 1024
        }
      );
      const cand = res.data?.candidates?.[0];
      const outParts = cand?.content?.parts || [];
      const text = outParts.filter(p => !p.thought).map(p => p.text || '').join('').trim() ||
        outParts.map(p => p.text || '').join('').trim();
      if (!text) {
        const block = res.data?.promptFeedback?.blockReason || cand?.finishReason || 'empty response';
        throw new Error(`Gemini returned no text (${block})`);
      }
      const parsed = parseReplyText(text);
      console.log('[ai] gemini-video succeeded');
      return normalizeResult(parsed);
    } catch (err) {
      if (err.code === 'AI_BUDGET') throw err;
      lastErr = err;
      if (err.code === 'AI_UPSTREAM') throw err;
      if (!isRetryableKeyError(err)) break;
    }
  }
  throw upstreamError('Gemini video', lastErr);
}

module.exports = {
  analyzeText,
  analyzeTextWithTranscript,
  analyzeVision,
  analyzeVisionFrames,
  analyzeVideo,
  transcribeAudio,
  isConfigured,
  extractJson,
  normalizeResult,
  TEXT_MODEL: NVIDIA_TEXT_MODEL,
  VISION_MODEL: NVIDIA_VISION_MODEL,
  GEMINI_MODEL,
  GROQ_MODEL,
  OPENROUTER_MODEL
};
