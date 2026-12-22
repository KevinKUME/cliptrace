# ClipTrace

Identify the movie, TV show, or animated series a short video clip comes from.
Paste a TikTok / YouTube / X / Instagram / Vimeo URL and ClipTrace reads the
metadata around it (title, description, channel, thumbnail) and asks an AI
model to name the source.

ClipTrace is free and open source. No paywall, no accounts, no sign-in. A small
daily rate cap per IP keeps the AI bill sustainable.

## Stack

- Node.js 18+ / Express 4
- NVIDIA NIM (OpenAI-compatible Chat Completions API) for text + vision
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) (optional, recommended) for TikTok/Instagram/X metadata when oEmbed is empty or pages block bots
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

The server needs nothing but `NVIDIA_API_KEY`. Each IP gets `DAILY_LIMIT`
searches per day (default 10, counted only on successful analyses, reset at
midnight UTC). If the NVIDIA account does not support vision on the chosen
model, ClipTrace automatically falls back to metadata-only (text) analysis.

## Environment

| Variable | Required | Description |
| --- | --- | --- |
| `NVIDIA_API_KEY` | yes | NIM API key from https://build.nvidia.com |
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
- Identification uses surrounding metadata plus an optional thumbnail frame. It
  is not frame-by-frame video analysis; obscure or unlabeled clips will be hard.
- Per-IP caps are held in memory and reset on restart as well as at midnight
  UTC. For a multi-instance deployment, put a shared store (e.g. Redis) behind
  `middleware/rateLimit.js`.
- v3.1.0 removed accounts, Firebase, MongoDB and payments entirely.

## License

MIT. See [LICENSE](LICENSE).
