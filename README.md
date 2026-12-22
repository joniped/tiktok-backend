# tiktok-backend

Zero-dependency Node.js (ESM) serverless API for Vercel that extracts and streams TikTok media with SSRF protections, multi-strategy extraction, range-aware streaming, and multi-CDN fallback.

## Features

- **Web, mobile, short, and TikTok Lite links**: Accepts plain URLs or pasted share messages (automatically skipping promotional `/tiktoklite` links).
  - Standard web: `https://www.tiktok.com/@user/video/<id>` and `/photo/<id>`
  - Short links: `vm.tiktok.com/...`, `vt.tiktok.com/...`, `t.tiktok.com/...`, `www.tiktok.com/t/...`
  - TikTok Lite: `lite.tiktok.com/t/...` and full TikTok Lite share text
  - Mobile & embeds: `m.tiktok.com/v/<id>.html`, `/i18n/share/video/<id>`, `/embed/v2/<id>`, `/player/v1/<id>`, and query-param links (`?item_id=`, `?aweme_id=`, `?video_id=`, `?share_item_id=`)
  - Public playlists / collections / free drama episodes: `/@user/playlist/<name>-<id>`, `/@user/collection/<name>-<id>`, `/playlist/<id>`
- **Extraction pipeline**:
  1. TikTok SSR hydration JSON (`__UNIVERSAL_DATA_FOR_REHYDRATION__`, falling back to legacy `SIGI_STATE`)
  2. Mobile `aweme/v1/multi/aweme/detail/` endpoint (best-effort; configurable via `TIKTOK_API_BASE`)
  3. Official TikTok oEmbed check on failure (returns `502` with `details.partial_metadata` when the post is public but stream extraction is blocked)
- **Streaming downloads**: Streams MP4, audio, and images directly with `Readable.fromWeb`, forwards HTTP `Range` requests (`206 Partial Content`), falls back across multiple TikTok CDN URLs on `403`/failures, and sanitizes `Content-Disposition` filenames.
- **Security**: Per-hop SSRF allowlist on all redirects (blocking IPs, localhost, non-HTTP schemes, credentials, and non-TikTok domains), CORS configuration, request timeouts/retries, and strict cookie isolation (auth cookies are never forwarded to media CDN hosts or accepted via query params).

## Endpoint

`GET /api/download` or `POST /api/download` (JSON body)

### Parameters

| Parameter | Default | Description |
| --- | --- | --- |
| `url` | required | TikTok URL or pasted share text |
| `download` | `false` | Set `true` to stream the media file directly |
| `index` | `0` | Zero-based slide index (for photo posts) or episode index (for playlists/dramas) |
| `quality` | `hd` | Video stream selection when `download=true`: `hd`, `no_watermark`/`nowm`/`sd`, or `watermark`/`wm` |
| `type` | `auto` | Media selection when `download=true`: `auto`, `video`, `audio`/`music`, or `image` |

### Examples

```bash
# JSON metadata (web or TikTok Lite share text)
curl "https://<your-deployment>/api/download?url=https://lite.tiktok.com/t/ZS98bbXvmGFNr"

# Direct HD video stream
curl -L -o video.mp4 "https://<your-deployment>/api/download?url=https://www.tiktok.com/@user/video/7450000000000000001&download=true&quality=hd"

# Audio stream from a video or photo slideshow
curl -L -o audio.mp3 "https://<your-deployment>/api/download?url=https://www.tiktok.com/@user/photo/7450000000000000002&download=true&type=audio"

# Public drama playlist metadata
curl "https://<your-deployment>/api/download?url=https://www.tiktok.com/@studio/playlist/My-Drama-7452028355702639390"

# Stream episode 0 from a public drama playlist
curl -L -o ep1.mp4 "https://<your-deployment>/api/download?url=https://www.tiktok.com/@studio/playlist/My-Drama-7452028355702639390&download=true&index=0"
```

## Environment Variables

| Variable | Description |
| --- | --- |
| `TIKTOK_COOKIE` | Optional TikTok session cookie for downloading **your own** private videos or videos your account is authorized to view |
| `ALLOWED_ORIGIN` | Optional exact CORS origin (defaults to `*`, without credentials) |
| `REQUEST_TIMEOUT_MS` | Per-request upstream timeout in milliseconds (default `10000`) |
| `TIKTOK_API_BASE` | Optional HTTPS base URL for a compatible `aweme` detail endpoint |

## Private Videos, Drama/Series & Limitations

- **Private videos**: Privacy controls are not bypassed. Private or login-gated posts return `403` (`PRIVATE_VIDEO` or `LOGIN_REQUIRED`) unless an authorized session cookie is configured via `TIKTOK_COOKIE` or passed in the `X-TikTok-Cookie` request header. Cookies in `?cookie=` query parameters are ignored so credentials are not leaked into logs/referers. Auth cookies are only sent over HTTPS to exact TikTok web/API hosts—never to media CDN hosts or redirected off-domain hosts.
- **Drama / Series / PineDrama**: Public episodic micro-dramas posted as TikTok videos or public playlists/collections are supported. Paid/locked TikTok Series episodes return `402 PAID_CONTENT`, and standalone PineDrama app URLs return `422 UNSUPPORTED_PLATFORM`. Paywalls and DRM are not bypassed.
- **Anti-bot / datacenter IPs**: TikTok frequently challenges or blocks datacenter IP ranges (including serverless hosts) and returns empty `200 OK` bodies on unsigned mobile API requests. This API does not implement reverse-engineered signature spoofing (`X-Argus`, `X-Gorgon`, etc.).

## Testing

Requires Node.js 20+:

```bash
npm test
```
