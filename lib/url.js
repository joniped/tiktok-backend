import net from "node:net";
import { ApiError } from "./errors.js";

const MAX_INPUT_LENGTH = 2048;

const TIKTOK_PAGE_SUFFIXES = [
  "tiktok.com",
  "tiktokv.com",
  "tiktokv.us",
  "tiktok.org",
];

const TIKTOK_AUTH_HOST_EXACT = new Set([
  "www.tiktok.com",
  "m.tiktok.com",
  "lite.tiktok.com",
  "tiktok.com",
]);

const TIKTOK_CDN_SUFFIXES = [
  "tiktokcdn.com",
  "tiktokcdn-us.com",
  "tiktokcdn-eu.com",
  "tiktokcdn-in.com",
  "tiktok.com",
  "tiktokv.com",
  "tiktokv.us",
  "muscdn.com",
  "musical.ly",
  "byteoversea.com",
  "ibytedtos.com",
  "ttwstatic.com",
];

const PROMO_PATH_PREFIXES = [
  "/tiktoklite",
  "/download",
  "/about",
  "/legal",
  "/business",
  "/help",
  "/community-guidelines",
  "/privacy",
  "/terms",
];

const PINEDRAMA_SUFFIXES = ["pinedrama.com"];

function normalizeHost(hostname) {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

function matchesSuffix(host, suffixes) {
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function isDisallowedHostFormat(host) {
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (net.isIP(bare) !== 0) {
    return true;
  }
  return false;
}

export function assertSafeHttpUrl(rawUrl, suffixes) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ApiError(400, "INVALID_URL", "Invalid URL format");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ApiError(400, "INVALID_URL", "Only http and https URLs are allowed");
  }

  if (parsed.username || parsed.password) {
    throw new ApiError(400, "INVALID_URL", "URLs with embedded credentials are not allowed");
  }

  const host = normalizeHost(parsed.hostname);
  if (isDisallowedHostFormat(host) || !matchesSuffix(host, suffixes)) {
    throw new ApiError(400, "UNSUPPORTED_HOST", "URL host is not an allowed TikTok domain");
  }

  return parsed;
}

export function isTikTokPageUrl(rawUrl) {
  try {
    assertSafeHttpUrl(rawUrl, TIKTOK_PAGE_SUFFIXES);
    return true;
  } catch {
    return false;
  }
}

export function isTikTokAuthEligibleUrl(rawUrl) {
  try {
    const parsed = assertSafeHttpUrl(rawUrl, TIKTOK_PAGE_SUFFIXES);
    if (parsed.protocol !== "https:") return false;
    const host = normalizeHost(parsed.hostname);
    return TIKTOK_AUTH_HOST_EXACT.has(host) || /^api\d*-normal.*\.tiktokv\.(com|us)$/.test(host);
  } catch {
    return false;
  }
}

export function isTikTokCdnUrl(rawUrl) {
  try {
    assertSafeHttpUrl(rawUrl, TIKTOK_CDN_SUFFIXES);
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts a valid TikTok URL from a plain URL or pasted share text
 * (including TikTok Lite share messages that append a /tiktoklite promo URL).
 */
export function extractTikTokUrl(rawInput) {
  if (typeof rawInput !== "string") {
    throw new ApiError(400, "MISSING_URL", "No URL provided");
  }

  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new ApiError(400, "MISSING_URL", "No URL provided");
  }

  if (trimmed.length > MAX_INPUT_LENGTH) {
    throw new ApiError(400, "INVALID_URL", "URL input is too long");
  }

  const matches = trimmed.match(/https?:\/\/[^\s<>"{}|\\^`]+/gi) || [];
  const candidates = matches.length > 0 ? matches : [trimmed];

  let foundPromo = false;
  let foundPineDrama = false;

  for (const rawCandidate of candidates) {
    const cleaned = rawCandidate.replace(/[).,;!?"'>\]]+$/, "");
    let parsed;
    try {
      parsed = new URL(cleaned);
    } catch {
      continue;
    }

    const host = normalizeHost(parsed.hostname);
    if (matchesSuffix(host, PINEDRAMA_SUFFIXES)) {
      foundPineDrama = true;
      continue;
    }

    if (isDisallowedHostFormat(host) || !matchesSuffix(host, TIKTOK_PAGE_SUFFIXES)) {
      continue;
    }

    if (parsed.username || parsed.password) {
      throw new ApiError(400, "INVALID_URL", "URLs with embedded credentials are not allowed");
    }

    const pathLower = parsed.pathname.toLowerCase();
    if (PROMO_PATH_PREFIXES.some((prefix) => pathLower === prefix || pathLower.startsWith(`${prefix}/`))) {
      foundPromo = true;
      continue;
    }

    // Normalize scheme to https for outbound requests
    parsed.protocol = "https:";
    return parsed.toString();
  }

  if (foundPineDrama) {
    throw new ApiError(
      422,
      "UNSUPPORTED_PLATFORM",
      "PineDrama standalone app content is not supported via web extraction"
    );
  }

  if (foundPromo) {
    throw new ApiError(
      400,
      "INVALID_URL",
      "The provided link points to a TikTok promo or help page, not a video, photo, or playlist"
    );
  }

  throw new ApiError(400, "INVALID_URL", "No valid TikTok URL found in input");
}

export function detectSource(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "web";
  }

  const host = normalizeHost(parsed.hostname);
  const path = parsed.pathname.toLowerCase();

  if (host === "lite.tiktok.com" || parsed.searchParams.get("enter_from") === "tiktok_lite") {
    return "lite";
  }
  if (host === "vm.tiktok.com" || host === "vt.tiktok.com" || host === "t.tiktok.com" || path.startsWith("/t/")) {
    return "short";
  }
  if (host === "m.tiktok.com") {
    return "mobile";
  }
  if (path.startsWith("/embed/") || path.startsWith("/player/")) {
    return "embed";
  }
  return "web";
}

export function isShortTikTokUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = normalizeHost(parsed.hostname);
  const path = parsed.pathname.toLowerCase();
  return (
    host === "vm.tiktok.com" ||
    host === "vt.tiktok.com" ||
    host === "t.tiktok.com" ||
    (host === "lite.tiktok.com" && (path.startsWith("/t/") || !extractVideoIdFromParsed(parsed))) ||
    path.startsWith("/t/")
  );
}

function extractVideoIdFromParsed(parsed) {
  const path = parsed.pathname;
  const patterns = [
    /\/video\/(\d{6,25})/i,
    /\/photo\/(\d{6,25})/i,
    /\/v\/(\d{6,25})(?:\.html)?/i,
    /\/i18n\/share\/video\/(\d{6,25})/i,
    /\/share\/video\/(\d{6,25})/i,
    /\/embed\/(?:v2\/)?(\d{6,25})/i,
    /\/player\/v1\/(\d{6,25})/i,
  ];

  for (const pattern of patterns) {
    const match = path.match(pattern);
    if (match) return match[1];
  }

  for (const key of ["item_id", "aweme_id", "video_id", "share_item_id"]) {
    const val = parsed.searchParams.get(key);
    if (val && /^\d{6,25}$/.test(val)) {
      return val;
    }
  }

  return null;
}

/**
 * Classifies a resolved TikTok URL into a structured target descriptor.
 * @returns {{
 *   kind: "video" | "photo" | "playlist" | "collection" | "series" | "drama" | "unknown",
 *   id: string | null,
 *   username: string | null,
 *   canonicalUrl: string,
 *   source: string,
 * }}
 */
export function parseTikTokTarget(rawUrl) {
  const parsed = assertSafeHttpUrl(rawUrl, TIKTOK_PAGE_SUFFIXES);
  const path = parsed.pathname;
  const source = detectSource(rawUrl);

  const userMatch = path.match(/\/@([a-zA-Z0-9._-]+)/);
  const username = userMatch ? userMatch[1] : null;

  // Paid / episodic series & drama links
  const seriesMatch = path.match(/\/series\/(?:[^/]*-)?(\d{6,25})/i);
  if (seriesMatch) {
    return {
      kind: "series",
      id: seriesMatch[1],
      username,
      canonicalUrl: parsed.toString(),
      source,
    };
  }

  const dramaMatch = path.match(/\/(?:drama|short-drama|mini-drama)\/(?:[^/]*-)?(\d{6,25})/i);
  if (dramaMatch) {
    return {
      kind: "drama",
      id: dramaMatch[1],
      username,
      canonicalUrl: parsed.toString(),
      source,
    };
  }

  const playlistMatch = path.match(/\/playlist\/(?:[^/]*-)?(\d{6,25})/i);
  if (playlistMatch) {
    return {
      kind: "playlist",
      id: playlistMatch[1],
      username,
      canonicalUrl: username
        ? `https://www.tiktok.com/@${username}/playlist/${playlistMatch[1]}`
        : `https://www.tiktok.com/playlist/${playlistMatch[1]}`,
      source,
    };
  }

  const collectionMatch = path.match(/\/collection\/(?:[^/]*-)?(\d{6,25})/i);
  if (collectionMatch) {
    return {
      kind: "collection",
      id: collectionMatch[1],
      username,
      canonicalUrl: parsed.toString(),
      source,
    };
  }

  const videoId = extractVideoIdFromParsed(parsed);
  if (videoId) {
    const isPhoto = /\/photo\/\d+/i.test(path);
    const kind = isPhoto ? "photo" : "video";
    const segment = isPhoto ? "photo" : "video";
    const canonicalUrl = username
      ? `https://www.tiktok.com/@${username}/${segment}/${videoId}`
      : `https://www.tiktok.com/@tiktok/${segment}/${videoId}`;

    return {
      kind,
      id: videoId,
      username,
      canonicalUrl,
      source,
    };
  }

  // Detect PineDrama / generic mini-drama web landing paths
  if (/\/(?:drama|short-drama|mini-drama)\/?$/i.test(path)) {
    return {
      kind: "drama",
      id: null,
      username,
      canonicalUrl: parsed.toString(),
      source,
    };
  }

  return {
    kind: "unknown",
    id: null,
    username,
    canonicalUrl: parsed.toString(),
    source,
  };
}

/**
 * Safely rewrites TikTok's watermarked playback path segment (/playwm/) to /play/
 * without corrupting query strings or signatures.
 */
export function stripWatermarkSegment(url) {
  if (!url || typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    parsed.pathname = parsed.pathname.replace(/\/playwm(\/|$)/i, "/play$1");
    return parsed.toString();
  } catch {
    return url;
  }
}

export function sanitizeFilename(value, fallback = "tiktok_media") {
  const cleaned = String(value || "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return cleaned || fallback;
}

export { TIKTOK_PAGE_SUFFIXES, TIKTOK_CDN_SUFFIXES };
