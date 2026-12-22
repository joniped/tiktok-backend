import { Readable } from "node:stream";
import { ApiError, toErrorResponse } from "../lib/errors.js";
import { extractPlaylistOrDrama, extractVideoOrPhoto } from "../lib/extractors.js";
import {
  fetchMediaWithFallback,
  probeMediaSizeMB,
  resolveTikTokUrl,
  sanitizeCookieHeader,
} from "../lib/http.js";
import {
  detectSource,
  extractTikTokUrl,
  isShortTikTokUrl,
  parseTikTokTarget,
  sanitizeFilename,
} from "../lib/url.js";

export const config = {
  api: {
    responseLimit: false,
  },
};

function setCorsHeaders(req, res) {
  const configuredOrigin = process.env.ALLOWED_ORIGIN?.trim();
  const origin = configuredOrigin || "*";

  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, X-TikTok-Cookie, Range"
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range, Accept-Ranges, Content-Disposition"
  );
  if (configuredOrigin && configuredOrigin !== "*") {
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function getHeader(req, name) {
  const headers = req.headers || {};
  const value = headers[name.toLowerCase()] ?? headers[name];
  if (Array.isArray(value)) return value[0];
  return typeof value === "string" ? value : "";
}

async function readRequestParams(req) {
  const query = req.query || {};
  if (req.method === "GET") {
    return {
      url: query.url,
      download: query.download,
      index: query.index,
      quality: query.quality,
      type: query.type,
    };
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = body.trim() ? JSON.parse(body) : {};
    } catch {
      throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON");
    }
  }

  if (body == null && typeof req.on === "function") {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > 16 * 1024) {
        throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body is too large");
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON");
      }
    } else {
      body = {};
    }
  }

  const data = body && typeof body === "object" ? body : {};
  return {
    url: data.url ?? query.url,
    download: data.download ?? query.download,
    index: data.index ?? query.index,
    quality: data.quality ?? query.quality,
    type: data.type ?? query.type,
  };
}

function parseBool(value) {
  if (value === true) return true;
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    return lowered === "true" || lowered === "1" || lowered === "yes";
  }
  return false;
}

function parseNonNegativeInt(value, fallback = 0) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== String(value).trim()) {
    throw new ApiError(400, "INVALID_INDEX", "index must be a non-negative integer");
  }
  return parsed;
}

function buildDirectEndpoint(originalUrl, extraParams = {}) {
  const qs = new URLSearchParams({
    url: originalUrl,
    download: "true",
    ...extraParams,
  });
  return `/api/download?${qs.toString()}`;
}

function inferImageExtension(contentType, mediaUrl) {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("webp")) return "webp";
  if (ct.includes("png")) return "png";
  if (ct.includes("heic")) return "heic";
  if (/\.webp(\?|$)/i.test(mediaUrl || "")) return "webp";
  if (/\.png(\?|$)/i.test(mediaUrl || "")) return "png";
  return "jpg";
}

async function streamMediaResponse(req, res, { candidates, ephemeralCookie, defaultContentType, filenameBase, defaultExt, forceImageExt = false }) {
  const rangeHeader = getHeader(req, "range") || null;
  const { response: mediaRes, url: finalMediaUrl } = await fetchMediaWithFallback(
    candidates,
    {
      ephemeralCookie,
      rangeHeader,
    }
  );

  const rawContentType = mediaRes.headers.get("content-type") || "";
  const contentType = rawContentType.split(";")[0].trim() || defaultContentType;
  const ext = forceImageExt ? inferImageExtension(contentType, finalMediaUrl) : defaultExt;
  const safeName = `${sanitizeFilename(filenameBase)}.${ext}`;

  res.statusCode = mediaRes.status === 206 ? 206 : 200;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
  res.setHeader("Accept-Ranges", mediaRes.headers.get("accept-ranges") || "bytes");

  const contentLength = mediaRes.headers.get("content-length");
  if (contentLength) {
    res.setHeader("Content-Length", contentLength);
  }
  const contentRange = mediaRes.headers.get("content-range");
  if (contentRange) {
    res.setHeader("Content-Range", contentRange);
  }

  if (!mediaRes.body) {
    res.end();
    return;
  }

  if (typeof Readable.fromWeb === "function" && typeof res.pipe !== "function" && typeof res.write === "function") {
    const nodeStream = Readable.fromWeb(mediaRes.body);
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        if (!nodeStream.destroyed) nodeStream.destroy();
      };
      if (typeof res.on === "function") {
        res.on("close", () => {
          if (!res.writableEnded) {
            cleanup();
            resolve();
          }
        });
      }
      nodeStream.on("error", (err) => {
        cleanup();
        if (!res.headersSent) {
          reject(err);
        } else {
          res.destroy?.(err);
          resolve();
        }
      });
      res.on("error", (err) => {
        cleanup();
        reject(err);
      });
      res.on("finish", resolve);
      nodeStream.pipe(res);
    });
    return;
  }

  const buffer = Buffer.from(await mediaRes.arrayBuffer());
  res.send(buffer);
}

function selectVideoCandidates(video, qualityParam) {
  const q = String(qualityParam || "hd").trim().toLowerCase();
  if (q === "watermark" || q === "wm") {
    return {
      candidates: video.watermarkCandidates.length > 0 ? video.watermarkCandidates : video.hdCandidates,
      label: "wm",
    };
  }
  if (q === "no_watermark" || q === "nowm" || q === "sd") {
    return {
      candidates: video.noWatermarkCandidates.length > 0 ? video.noWatermarkCandidates : video.hdCandidates,
      label: "nowm",
    };
  }
  return {
    candidates: video.hdCandidates.length > 0 ? video.hdCandidates : video.noWatermarkCandidates,
    label: "hd",
  };
}

function resolveAuthCookie(req) {
  // Only accept user cookies via request header or server env var (never query params).
  const headerCookie = sanitizeCookieHeader(getHeader(req, "x-tiktok-cookie"));
  if (headerCookie) return headerCookie;
  return sanitizeCookieHeader(process.env.TIKTOK_COOKIE || "");
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }

  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST, OPTIONS");
    return res.status(405).json({
      status: false,
      code: "METHOD_NOT_ALLOWED",
      message: "Only GET, POST, and OPTIONS methods are allowed",
    });
  }

  try {
    const params = await readRequestParams(req);
    const extractedUrl = extractTikTokUrl(params.url);
    const wantDownload = parseBool(params.download);
    const mediaTypeParam = String(params.type || "auto").trim().toLowerCase();
    const qualityParam = String(params.quality || "hd").trim().toLowerCase();
    const authCookie = resolveAuthCookie(req);

    if (!["auto", "video", "audio", "music", "image"].includes(mediaTypeParam)) {
      throw new ApiError(
        400,
        "INVALID_TYPE",
        "type must be one of: auto, video, audio, music, image"
      );
    }

    // Resolve short/redirect links (vm, vt, /t/, lite.tiktok.com) or parse directly
    const inputSource = detectSource(extractedUrl);
    let resolvedUrl = extractedUrl;
    let preloadedHtml = null;
    let preloadedCookie = "";

    let target = parseTikTokTarget(extractedUrl);
    if (isShortTikTokUrl(extractedUrl) || target.kind === "unknown") {
      const resolved = await resolveTikTokUrl(extractedUrl, { authCookie });
      resolvedUrl = resolved.finalUrl;
      preloadedHtml = resolved.html;
      preloadedCookie = resolved.ephemeralCookie;
      target = parseTikTokTarget(resolvedUrl);
    }

    // PLAYLIST / COLLECTION / DRAMA / SERIES
    if (
      target.kind === "playlist" ||
      target.kind === "collection" ||
      target.kind === "drama" ||
      target.kind === "series"
    ) {
      const { playlist, ephemeralCookie } = await extractPlaylistOrDrama(target, {
        authCookie,
        preloadedHtml,
        preloadedCookie,
      });

      if (wantDownload) {
        const epIndex = parseNonNegativeInt(params.index, 0);
        const episode = playlist.episodes[epIndex];
        if (!episode) {
          throw new ApiError(
            404,
            "EPISODE_NOT_FOUND",
            `Episode index ${epIndex} is out of range (total: ${playlist.episodes.length})`
          );
        }
        if (episode.is_paid) {
          throw new ApiError(
            402,
            "PAID_CONTENT",
            "This drama or series episode requires purchase on TikTok and cannot be downloaded without entitlement."
          );
        }

        const epTarget = parseTikTokTarget(episode.url);
        const { media: epMedia, ephemeralCookie: epCookie } = await extractVideoOrPhoto(
          epTarget,
          { authCookie, preloadedCookie: ephemeralCookie }
        );

        if (mediaTypeParam === "audio" || mediaTypeParam === "music") {
          if (!epMedia.music?.candidates?.length) {
            throw new ApiError(404, "AUDIO_NOT_FOUND", "No audio stream available for this episode");
          }
          return await streamMediaResponse(req, res, {
            candidates: epMedia.music.candidates,
            ephemeralCookie: epCookie,
            defaultContentType: "audio/mpeg",
            filenameBase: `tiktok_${epMedia.id}_audio`,
            defaultExt: "mp3",
          });
        }

        if (epMedia.kind !== "video") {
          throw new ApiError(400, "UNSUPPORTED_MEDIA_TYPE", "Selected episode is not a video");
        }

        const selected = selectVideoCandidates(epMedia.video, qualityParam);
        return await streamMediaResponse(req, res, {
          candidates: selected.candidates,
          ephemeralCookie: epCookie,
          defaultContentType: "video/mp4",
          filenameBase: `tiktok_${epMedia.id}`,
          defaultExt: "mp4",
        });
      }

      return res.status(200).json({
        status: true,
        type: playlist.kind,
        source: inputSource,
        id: playlist.id,
        title: playlist.title,
        description: playlist.description,
        cover: playlist.cover,
        creator: playlist.creator,
        is_paid: playlist.is_paid,
        episode_count: playlist.episode_count,
        episodes: playlist.episodes,
        extraction_source: playlist.extraction_source,
      });
    }

    if (target.kind !== "video" && target.kind !== "photo") {
      throw new ApiError(400, "INVALID_URL", "Could not identify a TikTok video, photo, or playlist ID from URL");
    }

    const { media, ephemeralCookie } = await extractVideoOrPhoto(target, {
      authCookie,
      preloadedHtml,
      preloadedCookie,
    });

    // Audio-only direct download (works for both videos and photo slideshows)
    if (wantDownload && (mediaTypeParam === "audio" || mediaTypeParam === "music")) {
      if (!media.music?.candidates?.length) {
        throw new ApiError(404, "AUDIO_NOT_FOUND", "No audio stream available for this post");
      }
      return await streamMediaResponse(req, res, {
        candidates: media.music.candidates,
        ephemeralCookie,
        defaultContentType: "audio/mpeg",
        filenameBase: `tiktok_${media.id}_audio`,
        defaultExt: "mp3",
      });
    }

    // IMAGE SLIDESHOW
    if (media.kind === "images") {
      if (wantDownload) {
        const imgIndex = parseNonNegativeInt(params.index, 0);
        const imgEntry = media.images[imgIndex];
        if (!imgEntry) {
          throw new ApiError(
            400,
            "INVALID_INDEX",
            `Image index ${imgIndex} is out of range (total: ${media.images.length})`
          );
        }
        return await streamMediaResponse(req, res, {
          candidates: imgEntry.candidates,
          ephemeralCookie,
          defaultContentType: "image/jpeg",
          filenameBase: `tiktok_${media.id}_${imgIndex}`,
          defaultExt: "jpg",
          forceImageExt: true,
        });
      }

      const musicSizeMb = await probeMediaSizeMB(media.music?.url, ephemeralCookie);
      const imageUrls = media.images.map((img) => img.url);
      const imageDetails = media.images.map((img) => ({
        index: img.index,
        url: img.url,
        width: img.width,
        height: img.height,
        direct: buildDirectEndpoint(target.canonicalUrl, { index: String(img.index) }),
      }));

      return res.status(200).json({
        status: true,
        type: "images",
        source: inputSource,
        id: media.id,
        region: media.region,
        created_at: media.created_at,
        description: media.description,
        is_private: media.is_private,
        is_paid: media.is_paid,
        author: media.author,
        stats: media.stats,
        drama: media.drama,
        images: imageUrls,
        image_details: imageDetails,
        total_images: imageUrls.length,
        thumbnail: media.thumbnail,
        download: {
          images: imageDetails.map((img) => img.direct),
          direct_audio: media.music?.url
            ? buildDirectEndpoint(target.canonicalUrl, { type: "audio" })
            : null,
        },
        music: media.music
          ? {
              id: media.music.id,
              title: media.music.title,
              author: media.music.author,
              duration: media.music.duration,
              url: media.music.url,
              cover: media.music.cover,
              size_mb: musicSizeMb,
            }
          : null,
        extraction_source: media.extraction_source,
      });
    }

    // VIDEO
    if (wantDownload) {
      const selected = selectVideoCandidates(media.video, qualityParam);
      if (selected.candidates.length === 0) {
        throw new ApiError(404, "VIDEO_NOT_FOUND", "No downloadable video stream found");
      }
      return await streamMediaResponse(req, res, {
        candidates: selected.candidates,
        ephemeralCookie,
        defaultContentType: "video/mp4",
        filenameBase: `tiktok_${media.id}_${selected.label}`,
        defaultExt: "mp4",
      });
    }

    const [videoSizeResult, musicSizeResult] = await Promise.allSettled([
      probeMediaSizeMB(media.video.hd, ephemeralCookie),
      probeMediaSizeMB(media.music?.url, ephemeralCookie),
    ]);

    const sizeMB = videoSizeResult.status === "fulfilled" ? videoSizeResult.value : null;
    const musicSizeMB = musicSizeResult.status === "fulfilled" ? musicSizeResult.value : null;

    return res.status(200).json({
      status: true,
      type: "video",
      source: inputSource,
      id: media.id,
      region: media.region,
      created_at: media.created_at,
      description: media.description,
      duration: media.duration,
      duration_ms: media.duration_ms,
      thumbnail: media.thumbnail,
      size_mb: sizeMB,
      is_private: media.is_private,
      is_paid: media.is_paid,
      author: media.author,
      stats: media.stats,
      drama: media.drama,
      subtitles: media.subtitles,
      download: {
        no_watermark: media.video.noWatermark,
        watermark: media.video.watermark,
        hd: media.video.hd,
        direct: buildDirectEndpoint(target.canonicalUrl),
        direct_hd: buildDirectEndpoint(target.canonicalUrl, { quality: "hd" }),
        direct_nowm: buildDirectEndpoint(target.canonicalUrl, { quality: "nowm" }),
        direct_wm: media.video.watermark
          ? buildDirectEndpoint(target.canonicalUrl, { quality: "wm" })
          : null,
        direct_audio: media.music?.url
          ? buildDirectEndpoint(target.canonicalUrl, { type: "audio" })
          : null,
        qualities: media.video.qualities.map((q) => ({
          gear_name: q.gear_name,
          quality_type: q.quality_type,
          codec: q.codec,
          bitrate: q.bitrate,
          width: q.width,
          height: q.height,
          data_size: q.data_size,
          url: q.url,
        })),
      },
      music: media.music
        ? {
            id: media.music.id,
            title: media.music.title,
            author: media.music.author,
            duration: media.music.duration,
            url: media.music.url,
            cover: media.music.cover,
            size_mb: musicSizeMB,
          }
        : null,
      extraction_source: media.extraction_source,
    });
  } catch (err) {
    const { statusCode, body } = toErrorResponse(err);
    if (!res.headersSent) {
      return res.status(statusCode).json(body);
    }
    res.end();
  }
}
