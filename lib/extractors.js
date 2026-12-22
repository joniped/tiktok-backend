import { ApiError } from "./errors.js";
import {
  mergeCookieHeaders,
  mobileApiHeaders,
  safeFetch,
  webHeaders,
} from "./http.js";
import {
  TIKTOK_PAGE_SUFFIXES,
  isTikTokCdnUrl,
  stripWatermarkSegment,
} from "./url.js";

const DEFAULT_AWEME_API_BASE = "https://api16-normal-c-useast1a.tiktokv.com";

export function formatNumber(num) {
  const n = Number(num);
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.floor(n));
}

function toCount(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function uniqueValidCdnUrls(urls) {
  const out = [];
  const seen = new Set();
  for (const raw of urls) {
    if (!raw || typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (!isTikTokCdnUrl(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function pickUrlList(field) {
  if (!field) return [];
  if (typeof field === "string") return [field];
  if (Array.isArray(field)) return field.filter((u) => typeof u === "string");
  if (Array.isArray(field.UrlList)) return field.UrlList.filter((u) => typeof u === "string");
  if (Array.isArray(field.url_list)) return field.url_list.filter((u) => typeof u === "string");
  if (Array.isArray(field.urlList)) return field.urlList.filter((u) => typeof u === "string");
  return [];
}

/**
 * Extracts and parses a JSON payload from a TikTok SSR <script id="..."> tag.
 */
export function extractScriptJson(html, scriptId) {
  if (!html || typeof html !== "string") return null;
  const escapedId = scriptId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<script[^>]*\\sid\\s*=\\s*["']${escapedId}["'][^>]*>([\\s\\S]*?)<\\/script>`,
    "i"
  );
  const match = html.match(pattern);
  if (!match || !match[1]) return null;
  try {
    return JSON.parse(match[1].trim());
  } catch {
    return null;
  }
}

export function mapTikTokStatusCode(statusCode, statusMsg, hasAuthCookie) {
  const code = Number(statusCode);
  const detail = statusMsg ? ` (${statusMsg})` : "";

  if (code === 10222) {
    return new ApiError(
      403,
      "PRIVATE_VIDEO",
      hasAuthCookie
        ? `This video is private or restricted and the provided session does not have access${detail}`
        : `This video is private or restricted${detail}. Configure TIKTOK_COOKIE or pass an authorized X-TikTok-Cookie header for videos your account can view.`
    );
  }

  if (code === 209002) {
    return new ApiError(
      403,
      "LOGIN_REQUIRED",
      hasAuthCookie
        ? `TikTok requires an eligible logged-in session to view this content${detail}`
        : `TikTok requires login to view this content${detail}. Configure TIKTOK_COOKIE or pass an authorized X-TikTok-Cookie header.`
    );
  }

  if (code === 10221) {
    return new ApiError(
      404,
      "ACCOUNT_UNAVAILABLE",
      `Creator account is unavailable or restricted${detail}`
    );
  }

  if (code === 10204) {
    return new ApiError(
      404,
      "VIDEO_UNAVAILABLE",
      `Video is unavailable, removed, or region-restricted${detail}`
    );
  }

  if (Number.isFinite(code) && code !== 0) {
    return new ApiError(
      404,
      "CONTENT_UNAVAILABLE",
      `TikTok returned status ${code}${detail}`,
      { tiktok_status_code: code }
    );
  }

  return null;
}

function extractDramaInfo(item, isWeb) {
  const mix = isWeb ? item.mixInfo || item.mix_info : item.mix_info || item.mixInfo;
  const series = isWeb
    ? item.seriesInfo || item.series_info
    : item.series_info || item.seriesInfo;
  const drama = isWeb
    ? item.dramaInfo || item.drama_info
    : item.drama_info || item.dramaInfo;
  const playlistId = item.playlistId || item.playlist_id || mix?.id || mix?.mix_id || null;
  const username = (isWeb ? item.author?.uniqueId : item.author?.unique_id) || "";

  if (series && (series.id || series.series_id || series.title || series.name)) {
    const id = String(series.id || series.series_id || "");
    return {
      id: id || null,
      title: series.title || series.name || null,
      type: "series",
      episode_count: toCount(series.videoCount ?? series.video_count ?? series.episodeCount) || null,
      current_episode: toCount(series.episodeNumber ?? series.episode_number ?? series.index) || null,
      is_paid: Boolean(series.isPaid ?? series.is_paid ?? item.isPaid ?? item.paidContent ?? true),
      url: id ? `https://www.tiktok.com/series/${id}` : null,
    };
  }

  if (drama && (drama.id || drama.drama_id || drama.title || drama.name)) {
    const id = String(drama.id || drama.drama_id || "");
    return {
      id: id || null,
      title: drama.title || drama.name || null,
      type: "drama",
      episode_count: toCount(drama.episodeCount ?? drama.episode_count ?? drama.totalEpisodes) || null,
      current_episode: toCount(drama.currentEpisode ?? drama.episode_number ?? drama.index) || null,
      is_paid: Boolean(drama.isPaid ?? drama.is_paid ?? item.isPaid ?? item.paidContent),
      url: id ? `https://www.tiktok.com/drama/${id}` : null,
    };
  }

  if (mix || playlistId) {
    const id = playlistId ? String(playlistId) : null;
    const title = mix?.name || mix?.mix_name || mix?.title || null;
    const episodeCount =
      toCount(mix?.videoCount ?? mix?.statis?.updated_to_episode ?? mix?.statis?.total) || null;
    const currentEpisode =
      toCount(mix?.statis?.current_episode ?? mix?.episodeNumber) || null;
    const url =
      id && username
        ? `https://www.tiktok.com/@${username}/playlist/${id}`
        : id
          ? `https://www.tiktok.com/playlist/${id}`
          : null;

    return {
      id,
      title,
      type: "playlist",
      episode_count: episodeCount,
      current_episode: currentEpisode,
      is_paid: Boolean(item.isPaid || item.paidContent),
      url,
    };
  }

  return null;
}

function extractVideoData(item, isWeb) {
  const video = item.video || {};

  const wmCandidates = uniqueValidCdnUrls(
    pickUrlList(isWeb ? video.downloadAddr : video.download_addr)
  );

  const rawPlayUrls = pickUrlList(isWeb ? video.playAddr : video.play_addr);
  const nowmCandidates = uniqueValidCdnUrls(
    rawPlayUrls.map((u) => stripWatermarkSegment(u))
  );

  const rawBitrates = isWeb
    ? video.bitrateInfo || video.bit_rate || []
    : video.bit_rate || video.bitrateInfo || [];

  const qualities = [];
  if (Array.isArray(rawBitrates)) {
    const sorted = [...rawBitrates].sort(
      (a, b) => (b?.Bitrate ?? b?.bit_rate ?? 0) - (a?.Bitrate ?? a?.bit_rate ?? 0)
    );

    for (const entry of sorted) {
      const addr = entry?.PlayAddr || entry?.play_addr;
      const candidates = uniqueValidCdnUrls(
        pickUrlList(addr).map((u) => stripWatermarkSegment(u))
      );
      if (candidates.length === 0) continue;

      qualities.push({
        gear_name: entry?.GearName || entry?.gear_name || null,
        quality_type: entry?.QualityType ?? entry?.quality_type ?? null,
        codec: entry?.CodecType || entry?.codec_type || null,
        bitrate: entry?.Bitrate ?? entry?.bit_rate ?? null,
        width: addr?.Width ?? addr?.width ?? null,
        height: addr?.Height ?? addr?.height ?? null,
        data_size: toCount(addr?.DataSize ?? addr?.data_size) || null,
        url: candidates[0],
        candidates,
      });
    }
  }

  const bestQuality = qualities[0] || null;
  const hdCandidates = uniqueValidCdnUrls([
    ...(bestQuality?.candidates || []),
    ...nowmCandidates,
  ]);
  const fallbackNowmCandidates =
    nowmCandidates.length > 0 ? nowmCandidates : hdCandidates;

  return {
    watermark: wmCandidates[0] || null,
    watermarkCandidates: wmCandidates,
    noWatermark: fallbackNowmCandidates[0] || null,
    noWatermarkCandidates: fallbackNowmCandidates,
    hd: hdCandidates[0] || null,
    hdCandidates,
    qualities,
  };
}

function extractImages(item, isWeb) {
  const imageEntries = isWeb
    ? item.imagePost?.images || item.image_post_info?.images || []
    : item.image_post_info?.images || item.imagePost?.images || [];

  if (!Array.isArray(imageEntries) || imageEntries.length === 0) {
    return [];
  }

  const details = [];
  for (let i = 0; i < imageEntries.length; i += 1) {
    const img = imageEntries[i];
    const candidates = uniqueValidCdnUrls(
      pickUrlList(isWeb ? img?.imageURL || img?.display_image : img?.display_image || img?.imageURL)
    );
    if (candidates.length === 0) continue;
    details.push({
      index: details.length,
      url: candidates[0],
      candidates,
      width: img?.imageWidth ?? img?.display_image?.width ?? null,
      height: img?.imageHeight ?? img?.display_image?.height ?? null,
    });
  }
  return details;
}

function extractMusic(item, isWeb) {
  const music = item.music;
  if (!music) return null;

  const candidates = uniqueValidCdnUrls(
    pickUrlList(isWeb ? music.playUrl || music.play_url : music.play_url || music.playUrl)
  );
  const coverCandidates = uniqueValidCdnUrls(
    pickUrlList(
      isWeb
        ? music.coverLarge || music.coverMedium || music.cover_large
        : music.cover_large || music.cover_medium || music.coverLarge
    )
  );

  return {
    id: music.id_str || (music.id ? String(music.id) : null),
    title: music.title || null,
    author: music.authorName || music.author || null,
    duration: Number.isFinite(Number(music.duration)) ? Number(music.duration) : null,
    url: candidates[0] || null,
    candidates,
    cover: coverCandidates[0] || null,
  };
}

function extractSubtitles(item, isWeb) {
  const tracks = isWeb
    ? item.video?.subtitleInfos || []
    : item.video?.cla_info?.caption_infos || item.video?.subtitleInfos || [];

  if (!Array.isArray(tracks) || tracks.length === 0) return [];

  const out = [];
  for (const track of tracks) {
    const url =
      (typeof track?.Url === "string" && track.Url) ||
      (typeof track?.url === "string" && track.url) ||
      pickUrlList(track?.url_list)[0] ||
      null;
    if (!url || !isTikTokCdnUrl(url)) continue;
    out.push({
      language: track.LanguageCodeName || track.lang || track.language || "unknown",
      format: track.Format || track.format || "webvtt",
      url,
    });
  }
  return out;
}

/**
 * Normalizes a TikTok post from either web hydration (itemStruct) or mobile API (aweme).
 */
export function normalizeMediaItem(item, origin, fallbackId = null) {
  if (!item || typeof item !== "object") return null;
  const isWeb = origin === "web_hydration" || origin === "sigi_state";
  const id = String(item.id || item.aweme_id || fallbackId || "");
  if (!id) return null;

  const isPrivate = isWeb
    ? Boolean(item.privateItem || item.secret)
    : Boolean(item.status?.is_private || (item.status?.private_status && item.status.private_status !== 0));

  const authorObj = item.author || {};
  const avatarCandidates = uniqueValidCdnUrls(
    pickUrlList(
      isWeb
        ? authorObj.avatarLarger || authorObj.avatarMedium || authorObj.avatar_larger
        : authorObj.avatar_larger || authorObj.avatar_medium || authorObj.avatarLarger
    )
  );

  const author = {
    username: authorObj.uniqueId || authorObj.unique_id || "",
    nickname: authorObj.nickname || "",
    avatar: avatarCandidates[0] || "",
    verified: Boolean(authorObj.verified),
    private_account: Boolean(authorObj.privateAccount ?? authorObj.secret),
  };

  const statsObj = (isWeb ? item.stats || item.statsV2 : item.statistics) || {};
  const rawStats = {
    likes: toCount(statsObj.diggCount ?? statsObj.digg_count),
    views: toCount(statsObj.playCount ?? statsObj.play_count),
    comments: toCount(statsObj.commentCount ?? statsObj.comment_count),
    shares: toCount(statsObj.shareCount ?? statsObj.share_count),
    saves: toCount(statsObj.collectCount ?? statsObj.collect_count),
  };

  const stats = {
    likes: formatNumber(rawStats.likes),
    views: formatNumber(rawStats.views),
    comments: formatNumber(rawStats.comments),
    shares: formatNumber(rawStats.shares),
    saves: formatNumber(rawStats.saves),
    raw: rawStats,
  };

  const region = item.locationCreated || item.region || "Unknown";
  const description = item.desc || "";
  const createdAt = toCount(item.createTime ?? item.create_time) || null;
  const drama = extractDramaInfo(item, isWeb);
  const music = extractMusic(item, isWeb);
  const images = extractImages(item, isWeb);
  const isPaid = Boolean(
    item.isPaid ||
      item.paidContent ||
      drama?.is_paid
  );

  if (images.length > 0) {
    return {
      kind: "images",
      id,
      region,
      description,
      created_at: createdAt,
      author,
      stats,
      thumbnail: images[0].url,
      images,
      music,
      drama,
      is_private: isPrivate,
      is_paid: isPaid,
      extraction_source: origin,
    };
  }

  const videoData = extractVideoData(item, isWeb);
  const hasPlayableMedia =
    videoData.hdCandidates.length > 0 ||
    videoData.noWatermarkCandidates.length > 0 ||
    videoData.watermarkCandidates.length > 0;

  if (!hasPlayableMedia) {
    if (isPaid) {
      throw new ApiError(
        402,
        "PAID_CONTENT",
        "This drama or series episode requires purchase on TikTok and cannot be downloaded without entitlement."
      );
    }
    if (isPrivate) {
      throw new ApiError(
        403,
        "PRIVATE_VIDEO",
        "This video is private and no playable media stream was returned for the current session."
      );
    }
    return null;
  }

  const coverCandidates = uniqueValidCdnUrls(
    pickUrlList(
      isWeb
        ? item.video?.cover || item.video?.originCover || item.video?.dynamicCover
        : item.video?.cover || item.video?.origin_cover || item.video?.dynamic_cover
    )
  );

  const rawDuration = Number(item.video?.duration);
  let duration = null;
  let durationMs = null;
  if (Number.isFinite(rawDuration) && rawDuration > 0) {
    if (isWeb) {
      duration = rawDuration;
      durationMs = Math.round(rawDuration * 1000);
    } else {
      durationMs = Math.round(rawDuration);
      duration = Number((rawDuration / 1000).toFixed(2));
    }
  }

  return {
    kind: "video",
    id,
    region,
    description,
    created_at: createdAt,
    duration,
    duration_ms: durationMs,
    thumbnail: coverCandidates[0] || "",
    author,
    stats,
    video: videoData,
    music,
    subtitles: extractSubtitles(item, isWeb),
    drama,
    is_private: isPrivate,
    is_paid: isPaid,
    extraction_source: origin,
  };
}

/**
 * Attempts to parse a TikTok video or photo post from SSR HTML.
 */
export function parseVideoFromHtml(html, fallbackId = null, hasAuthCookie = false) {
  if (!html) return { media: null, error: null };

  const universal = extractScriptJson(html, "__UNIVERSAL_DATA_FOR_REHYDRATION__");
  if (universal && typeof universal === "object") {
    const scope = universal.__DEFAULT_SCOPE__ || universal;
    const videoDetail = scope["webapp.video-detail"];
    if (videoDetail && typeof videoDetail === "object") {
      const itemStruct = videoDetail.itemInfo?.itemStruct;
      if (itemStruct) {
        const media = normalizeMediaItem(itemStruct, "web_hydration", fallbackId);
        if (media) return { media, error: null };
      }

      if (videoDetail.statusCode !== undefined && Number(videoDetail.statusCode) !== 0) {
        return {
          media: null,
          error: mapTikTokStatusCode(
            videoDetail.statusCode,
            videoDetail.statusMsg,
            hasAuthCookie
          ),
        };
      }
    }
  }

  const sigi = extractScriptJson(html, "SIGI_STATE");
  if (sigi && typeof sigi === "object") {
    const itemModule = sigi.ItemModule;
    if (itemModule && typeof itemModule === "object") {
      const item =
        (fallbackId && itemModule[fallbackId]) || Object.values(itemModule)[0];
      if (item) {
        const media = normalizeMediaItem(item, "sigi_state", fallbackId);
        if (media) return { media, error: null };
      }
    }
  }

  return { media: null, error: null };
}

/**
 * Attempts to parse a public TikTok playlist, collection, or drama series page from SSR HTML.
 */
export function parsePlaylistFromHtml(html, target, hasAuthCookie = false) {
  if (!html) return { playlist: null, error: null };

  const universal = extractScriptJson(html, "__UNIVERSAL_DATA_FOR_REHYDRATION__");
  const sigi = extractScriptJson(html, "SIGI_STATE");

  let meta = null;
  let items = [];
  let origin = "web_hydration";

  if (universal && typeof universal === "object") {
    const scope = universal.__DEFAULT_SCOPE__ || universal;
    const detail =
      scope["webapp.playlist-detail"] ||
      scope["webapp.collection-detail"] ||
      scope["webapp.series-detail"] ||
      scope["webapp.drama-detail"];

    if (detail && typeof detail === "object") {
      if (detail.statusCode !== undefined && Number(detail.statusCode) !== 0) {
        return {
          playlist: null,
          error: mapTikTokStatusCode(detail.statusCode, detail.statusMsg, hasAuthCookie),
        };
      }

      meta =
        detail.mixInfo ||
        detail.playlistInfo ||
        detail.collectionInfo ||
        detail.seriesInfo ||
        detail.dramaInfo ||
        null;

      if (Array.isArray(detail.itemList)) {
        items = detail.itemList;
      } else if (Array.isArray(detail.episodes)) {
        items = detail.episodes;
      } else if (Array.isArray(detail.items)) {
        items = detail.items;
      }
    }
  }

  if ((!meta && items.length === 0) && sigi && typeof sigi === "object") {
    origin = "sigi_state";
    const moduleObj = sigi.PlaylistModule || sigi.MixModule || sigi.CollectionModule;
    if (moduleObj && typeof moduleObj === "object") {
      meta = (target.id && moduleObj[target.id]) || Object.values(moduleObj)[0] || null;
    }
    if (sigi.ItemModule && typeof sigi.ItemModule === "object") {
      items = Object.values(sigi.ItemModule);
    }
  }

  if (!meta && items.length === 0) {
    return { playlist: null, error: null };
  }

  const isPaid = Boolean(
    target.kind === "series" || meta?.isPaid || meta?.is_paid || meta?.paidContent
  );

  const creator = meta?.creator || meta?.author || {};
  const creatorUsername = creator.uniqueId || creator.unique_id || target.username || "";

  const episodes = items
    .map((entry, idx) => {
      const epId = String(entry?.id || entry?.aweme_id || entry?.itemId || "");
      if (!epId) return null;
      const authorName =
        entry?.author?.uniqueId || entry?.author?.unique_id || creatorUsername || "tiktok";
      const epUrl = `https://www.tiktok.com/@${authorName}/video/${epId}`;
      const cover = uniqueValidCdnUrls(
        pickUrlList(entry?.video?.cover || entry?.cover || entry?.thumbnail)
      )[0] || null;
      const durationRaw = Number(entry?.video?.duration ?? entry?.duration);
      const duration =
        Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : null;
      const epPaid = Boolean(entry?.isPaid || entry?.paidContent || (isPaid && !entry?.video?.playAddr));

      return {
        index: idx,
        episode: idx + 1,
        id: epId,
        title: entry?.title || entry?.desc || `Episode ${idx + 1}`,
        description: entry?.desc || "",
        duration,
        thumbnail: cover,
        url: epUrl,
        is_paid: epPaid,
        is_private: Boolean(entry?.privateItem || entry?.secret),
        download_endpoint: epPaid
          ? null
          : `/api/download?url=${encodeURIComponent(epUrl)}&download=true`,
      };
    })
    .filter(Boolean);

  return {
    playlist: {
      kind: target.kind === "series" || target.kind === "drama" ? target.kind : "playlist",
      id: String(meta?.id || meta?.mix_id || target.id || ""),
      title: meta?.name || meta?.title || meta?.mix_name || null,
      description: meta?.desc || meta?.description || "",
      cover:
        uniqueValidCdnUrls(
          pickUrlList(meta?.cover || meta?.coverLarge || meta?.cover_url)
        )[0] ||
        episodes[0]?.thumbnail ||
        null,
      creator: {
        username: creatorUsername,
        nickname: creator.nickname || "",
      },
      is_paid: isPaid,
      episode_count:
        toCount(meta?.videoCount ?? meta?.episodeCount ?? meta?.statis?.total) ||
        episodes.length,
      episodes,
      extraction_source: origin,
    },
    error: null,
  };
}

async function fetchMobileAwemeDetail(videoId, authCookie = "") {
  const configuredBase = process.env.TIKTOK_API_BASE?.trim();
  let apiBase = DEFAULT_AWEME_API_BASE;
  let allowedSuffixes = TIKTOK_PAGE_SUFFIXES;

  if (configuredBase) {
    try {
      const parsedBase = new URL(configuredBase);
      if (parsedBase.protocol === "https:") {
        apiBase = parsedBase.origin;
        allowedSuffixes = [parsedBase.hostname.toLowerCase()];
      }
    } catch {
      // Ignore invalid operator override and fall back to default endpoint
    }
  }

  const endpoint = `${apiBase}/aweme/v1/multi/aweme/detail/?aweme_ids=${encodeURIComponent(`[${videoId}]`)}`;
  const { response, ephemeralCookie } = await safeFetch(endpoint, {
    allowedSuffixes,
    headers: mobileApiHeaders(),
    authCookie,
    retries: 1,
    timeoutMs: 8000,
  });

  if (!response.ok) {
    response.body?.cancel?.().catch(() => {});
    return { media: null, ephemeralCookie: "" };
  }

  const rawText = await response.text();
  if (!rawText || !rawText.trim()) {
    // TikTok mobile API frequently returns HTTP 200 with an empty body without app signatures.
    return { media: null, ephemeralCookie };
  }

  let json;
  try {
    json = JSON.parse(rawText);
  } catch {
    return { media: null, ephemeralCookie };
  }

  const item = json?.aweme_details?.[0] || json?.aweme_list?.[0];
  if (!item) return { media: null, ephemeralCookie };

  return {
    media: normalizeMediaItem(item, "mobile_api", videoId),
    ephemeralCookie,
  };
}

async function fetchOEmbedMetadata(canonicalUrl) {
  try {
    const endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(canonicalUrl)}`;
    const { response } = await safeFetch(endpoint, {
      allowedSuffixes: TIKTOK_PAGE_SUFFIXES,
      headers: webHeaders({ Accept: "application/json" }),
      authCookie: "",
      retries: 0,
      timeoutMs: 5000,
    });
    if (!response.ok) {
      response.body?.cancel?.().catch(() => {});
      return null;
    }
    const data = await response.json();
    if (!data || typeof data !== "object") return null;
    return {
      title: data.title || null,
      author_name: data.author_name || null,
      author_url: data.author_url || null,
      thumbnail_url: data.thumbnail_url || null,
    };
  } catch {
    return null;
  }
}

/**
 * Resolves a video or photo target using web SSR hydration first, then mobile API,
 * then official oEmbed metadata fallback on failure.
 */
export async function extractVideoOrPhoto(target, options = {}) {
  const { authCookie = "", preloadedHtml = null, preloadedCookie = "" } = options;
  const hasAuthCookie = Boolean(authCookie);
  let collectedCookie = preloadedCookie;
  let webError = null;

  // Strategy 1: SSR HTML hydration (__UNIVERSAL_DATA_FOR_REHYDRATION__ / SIGI_STATE)
  try {
    let html = preloadedHtml;
    if (!html) {
      const pageRes = await safeFetch(target.canonicalUrl, {
        allowedSuffixes: TIKTOK_PAGE_SUFFIXES,
        headers: webHeaders(),
        authCookie,
        ephemeralCookie: collectedCookie,
        retries: 1,
      });
      collectedCookie = mergeCookieHeaders(collectedCookie, pageRes.ephemeralCookie);
      if (pageRes.response.ok) {
        html = await pageRes.response.text();
      } else {
        pageRes.response.body?.cancel?.().catch(() => {});
      }
    }

    if (html) {
      const parsed = parseVideoFromHtml(html, target.id, hasAuthCookie);
      if (parsed.media) {
        return { media: parsed.media, ephemeralCookie: collectedCookie };
      }
      webError = parsed.error;
    }
  } catch (err) {
    if (err instanceof ApiError && (err.code === "PRIVATE_VIDEO" || err.code === "PAID_CONTENT")) {
      throw err;
    }
    webError = err;
  }

  // Fail fast for explicit privacy/login gates when unauthenticated
  if (
    webError instanceof ApiError &&
    (webError.code === "PRIVATE_VIDEO" ||
      webError.code === "LOGIN_REQUIRED" ||
      webError.code === "PAID_CONTENT")
  ) {
    throw webError;
  }

  // Strategy 2: Mobile aweme detail endpoint (best effort; works with optional TIKTOK_API_BASE)
  try {
    const mobile = await fetchMobileAwemeDetail(target.id, authCookie);
    if (mobile.ephemeralCookie) {
      collectedCookie = mergeCookieHeaders(collectedCookie, mobile.ephemeralCookie);
    }
    if (mobile.media) {
      return { media: mobile.media, ephemeralCookie: collectedCookie };
    }
  } catch (err) {
    if (err instanceof ApiError && (err.code === "PRIVATE_VIDEO" || err.code === "PAID_CONTENT")) {
      throw err;
    }
  }

  if (webError instanceof ApiError) {
    throw webError;
  }

  // Strategy 3: Official oEmbed fallback so callers still learn whether the post is public
  const oembed = await fetchOEmbedMetadata(target.canonicalUrl);
  if (oembed) {
    throw new ApiError(
      502,
      "MEDIA_EXTRACTION_FAILED",
      "Post exists on TikTok, but downloadable media streams could not be extracted (TikTok may be blocking or challenging this server IP).",
      { partial_metadata: oembed }
    );
  }

  throw new ApiError(
    502,
    "MEDIA_EXTRACTION_FAILED",
    "Could not extract media from TikTok. The video may be private, deleted, region-restricted, or blocked by anti-bot protection."
  );
}

/**
 * Resolves a TikTok playlist, collection, drama, or series URL.
 */
export async function extractPlaylistOrDrama(target, options = {}) {
  const { authCookie = "", preloadedHtml = null, preloadedCookie = "" } = options;
  const hasAuthCookie = Boolean(authCookie);
  let collectedCookie = preloadedCookie;

  if (target.kind === "drama" && !target.id) {
    throw new ApiError(
      400,
      "INVALID_URL",
      "Provide a direct drama episode or playlist link rather than a general drama landing page."
    );
  }

  let html = preloadedHtml;
  if (!html) {
    const pageRes = await safeFetch(target.canonicalUrl, {
      allowedSuffixes: TIKTOK_PAGE_SUFFIXES,
      headers: webHeaders(),
      authCookie,
      ephemeralCookie: collectedCookie,
      retries: 1,
    });
    collectedCookie = mergeCookieHeaders(collectedCookie, pageRes.ephemeralCookie);
    if (pageRes.response.ok) {
      html = await pageRes.response.text();
    } else {
      pageRes.response.body?.cancel?.().catch(() => {});
      if (pageRes.response.status === 404) {
        throw new ApiError(404, "PLAYLIST_NOT_FOUND", "Playlist, collection, or drama was not found");
      }
    }
  }

  const parsed = parsePlaylistFromHtml(html, target, hasAuthCookie);
  if (parsed.playlist) {
    if (target.kind === "series" && parsed.playlist.is_paid && parsed.playlist.episodes.every((e) => e.is_paid)) {
      throw new ApiError(
        402,
        "PAID_CONTENT",
        "This TikTok Series is paid/locked and cannot be downloaded without purchase entitlement.",
        {
          series: {
            id: parsed.playlist.id,
            title: parsed.playlist.title,
            episode_count: parsed.playlist.episode_count,
          },
        }
      );
    }
    return { playlist: parsed.playlist, ephemeralCookie: collectedCookie };
  }

  if (parsed.error instanceof ApiError) {
    throw parsed.error;
  }

  if (target.kind === "series") {
    throw new ApiError(
      402,
      "PAID_CONTENT",
      "TikTok Series content is paid/protected and cannot be extracted without purchase entitlement."
    );
  }

  throw new ApiError(
    502,
    "PLAYLIST_EXTRACTION_FAILED",
    "Could not extract episodes for this playlist, collection, or drama. It may be private, app-only, or blocked from web extraction."
  );
}
