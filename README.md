# ClipTrace

Identify the movie, TV show, or animated series a short video clip comes from.
Paste a TikTok / YouTube / X / Instagram / Vimeo URL and ClipTrace reads the
metadata around it (title, description, channel, thumbnail) and asks an AI
model to name the source.

ClipTrace is free and open source. No paywall, no accounts, no sign-in. A small
daily rate cap per IP keeps the AI bill sustainable.

## Stack

- Node.js 18+ / Express 4
- Clip pipeline: [yt-dlp](https://github.com/yt-dlp/yt-dlp) downloads short clips, [ffmpeg](https://ffmpeg.org) extracts frames/audio, and Gemini 2.5 Flash watches + listens to the clip (video with audio) to identify it
- Fallback chain: NVIDIA NIM text -> Gemini text -> Groq (Llama/GPT-OSS) -> OpenRouter, with Groq Whisper transcription + frame vision when video analysis is not decisive
- Verification layer: AI answers are cross-checked against IMDb suggestions and Wikipedia (no more relying on AI alone)
- In-memory result cache (24h) + global daily AI call budget + comma-separated multi-key rotation
- Static single-page frontend served from `public/`
- No database, no authentication, no tracking

## Quick start

```bash
npm install
cp .env.example .env      # Windows: copy .env.example .env
# put your NVIDIA_API_KEY in .env
npm start
```

Open http://localhost:3000.

At minimum set one text provider (`NVIDIA_API_KEY` or `GEMINI_API_KEY`). For
clip understanding set `GEMINI_API_KEY`; for audio transcription and extra
fallbacks set `GROQ_API_KEY` / `OPENROUTER_API_KEY`. Put `yt-dlp` and
`ffmpeg`/`ffprobe` in `bin/` (or on PATH). Each IP gets `DAILY_LIMIT`
searches per day (default 10, counted only on successful analyses, reset at
midnight UTC).

## Environment

| Variable | Required | Description |
| --- | --- | --- |
| `NVIDIA_API_KEY` | one provider | NIM API key from https://build.nvidia.com (comma-separated keys rotate) |
| `GEMINI_API_KEY` | recommended | Gemini key; powers video+audio clip analysis and text/vision fallback (comma-separated rotates) |
| `GEMINI_MODEL` | no | Default `gemini-2.5-flash` |
| `GROQ_API_KEY` | recommended | Groq key; Whisper transcription + text fallback |
| `GROQ_MODEL` | no | Default `openai/gpt-oss-120b` |
| `GROQ_TRANSCRIBE_MODEL` | no | Default `whisper-large-v3-turbo` |
| `OPENROUTER_API_KEY` | no | OpenRouter key; free vision/text fallback |
| `OPENROUTER_MODEL` | no | Default `nvidia/nemotron-3.5-super-vl:free` |
| `CLIP_MAX_DURATION_S` | no | Max clip length downloaded for analysis, default `90` |
| `CLIP_MAX_MB` | no | Max clip size, default `18` |
| `AI_DAILY_BUDGET` | no | Global daily AI call budget across all IPs, default `300` |
| `CACHE_TTL_MS` | no | Result cache TTL, default 24h |
| `NVIDIA_BASE_URL` | no | Defaults to `https://integrate.api.nvidia.com/v1` (change for a self-hosted NIM) |
| `NVIDIA_MODEL` | no | Text model, default `nvidia/nemotron-3.5-lightning-30b-a3b` |
| `NVIDIA_VISION_MODEL` | no | Vision model, default `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` |
| `NVIDIA_MAX_TOKENS` | no | Text response cap, default `2048` |
| `NVIDIA_VISION_MAX_TOKENS` | no | Vision response cap, default `1536` |
| `NVIDIA_TIMEOUT_MS` | no | Upstream request timeout, default `90000` |
| `PORT` | no | Default `3000` |
| `ALLOWED_ORIGIN` | no | Extra CORS origin for the browser app |
| `YOUTUBE_API_KEY` | no | Adds video comments as identification context |
| `YT_DLP_PATH` | no | Path to a `yt-dlp` binary; defaults to `bin/yt-dlp(.exe)` or `yt-dlp` on PATH |
| `DAILY_LIMIT` | no | Daily cap per IP, default `10` |
| `TRUST_PROXY` | no | `1` (default) behind a tunnel/proxy so IP caps see real client IPs; `0` when direct |

Model IDs must be available in your NVIDIA NIM developer space. Swap them for
any OpenAI-compatible chat model that supports the same request shape (vision
models must accept `image_url` data URLs). Reasoning models that put output in
`reasoning_content` are supported.

## API

`POST /api/analyze`

```json
{ "url": "https://www.youtube.com/watch?v=..." }
```

No authentication. The daily cap is keyed by client IP.

Response:

```json
{
  "success": true,
  "result": {
    "movieName": "The Matrix",
    "type": "Movie",
    "year": "1999",
    "confidence": "High",
    "reasoning": "...",
    "summary": "...",
    "director": { "name": "Lana Wachowski", "filmography": [] },
    "cast": [{ "name": "Keanu Reeves", "role": "Cast" }],
    "genres": ["Action", "Sci-Fi"],
    "tags": ["Action", "Sci-Fi"]
  },
  "metadata": { "platform": "YouTube", "title": "...", "method": "text" },
  "remaining": 8,
  "limit": 10
}
```

Rate limit hit: HTTP `429` with `{ "error": "...", "remaining": 0, "limit": 10 }`.

`GET /api/health` reports service version, AI configuration status and the
daily limit.

## Deploying from a laptop

The app can run on a home machine behind a tunnel (Cloudflare Tunnel, ngrok)
or a reverse proxy. Point the tunnel at `http://localhost:3000`, set
`ALLOWED_ORIGIN` to the public origin, and keep `TRUST_PROXY=1` so per-IP caps
see real client IPs.

## Notes

- TikTok's oEmbed currently returns no title/author and TikTok's web pages serve
  a bot-block page to servers, so ClipTrace uses `yt-dlp` to read the caption and
  uploader. Download the binary into `bin/yt-dlp.exe` (Windows) or `bin/yt-dlp`:
  https://github.com/yt-dlp/yt-dlp/releases (or set `YT_DLP_PATH`). Without it,
  TikTok links fail with "Could not extract any information".
- Identification flow: metadata is analyzed first (fast path). If the metadata is
  weak/generic (common on TikTok/Instagram), ClipTrace downloads the clip (up to
  `CLIP_MAX_DURATION_S`/`CLIP_MAX_MB`), sends the video+audio to Gemini 2.5 Flash,
  and falls back to frame vision + Groq Whisper transcript + text analysis. Answers
  are then cross-checked against IMDb and Wikipedia and cached for 24h.
- Requires `ffmpeg`/`ffprobe` (`bin/ffmpeg.exe`, `bin/ffprobe.exe` on Windows)
  for frame/audio extraction, plus `yt-dlp` for downloading clips.
- Per-IP caps are held in memory and reset on restart as well as at midnight
  UTC. For a multi-instance deployment, put a shared store (e.g. Redis) behind
  `middleware/rateLimit.js`.
- v3.1.0 removed accounts, Firebase, MongoDB and payments entirely.
- v3.2.0 added real clip understanding (Gemini video+audio), provider fallbacks,
  Groq Whisper transcription, IMDb/Wikipedia verification, caching and AI budget.

## License

MIT. See [LICENSE](LICENSE).
