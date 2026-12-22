import { ApiError } from "./errors.js";
import {
  TIKTOK_CDN_SUFFIXES,
  TIKTOK_PAGE_SUFFIXES,
  assertSafeHttpUrl,
  isTikTokAuthEligibleUrl,
} from "./url.js";

const DEFAULT_TIMEOUT_MS = Number.parseInt(process.env.REQUEST_TIMEOUT_MS || "10000", 10) || 10000;
const MAX_REDIRECTS = 6;

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MOBILE_APP_UA =
  "com.zhiliaoapp.musically/2023501030 (Linux; U; Android 14; en_US; Pixel 8; Build/UQ1A.240205.002; Cronet/TTNetVersion:b4d74d15)";

// Cookie names that carry account authentication — never forward these to CDN media hosts.
const SENSITIVE_COOKIE_RE =
  /^(sessionid|sessionid_ss|sid_tt|sid_guard|uid_tt|uid_tt_ss|passport_auth_status|passport_csrf_token|multi_sids)$/i;

export function webHeaders(extra = {}) {
  return {
    "User-Agent": DESKTOP_UA,
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: "https://www.tiktok.com/",
    ...extra,
  };
}

export function mediaHeaders(extra = {}) {
  return {
    "User-Agent": DESKTOP_UA,
    Accept: "*/*",
    Referer: "https://www.tiktok.com/",
    ...extra,
  };
}

export function mobileApiHeaders(extra = {}) {
  return {
    "User-Agent": MOBILE_APP_UA,
    Accept: "application/json",
    "Accept-Language": "en-US,en;q=0.9",
    ...extra,
  };
}

/**
 * Normalizes a cookie header string and drops unsafe header-injection characters.
 */
export function sanitizeCookieHeader(rawCookie) {
  if (!rawCookie || typeof rawCookie !== "string") return "";
  const cleaned = rawCookie.replace(/[\r\n]+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned;
}

/**
 * Extracts non-sensitive anonymous session cookies (e.g. tt_chain_token, ttwid)
 * from a fetch Response's Set-Cookie headers so media CDN requests succeed.
 */
export function extractEphemeralCookies(headers) {
  if (!headers) return "";
  let setCookies = [];
  if (typeof headers.getSetCookie === "function") {
    setCookies = headers.getSetCookie();
  } else {
    const single = headers.get?.("set-cookie");
    if (single) {
      setCookies = single.split(/,(?=\s*[a-zA-Z0-9_-]+=)/);
    }
  }

  const pairs = [];
  for (const raw of setCookies) {
    const firstPart = raw.split(";")[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    if (SENSITIVE_COOKIE_RE.test(name)) continue;
    pairs.push(firstPart);
  }
  return pairs.join("; ");
}

/**
 * Merges two cookie header strings by cookie name (later values win).
 */
export function mergeCookieHeaders(baseCookie, overrideCookie) {
  const map = new Map();
  for (const src of [baseCookie, overrideCookie]) {
    if (!src) continue;
    for (const part of src.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();
      if (name) map.set(name, `${name}=${val}`);
    }
  }
  return Array.from(map.values()).join("; ");
}

/**
 * Strips authentication cookies so only anonymous CDN tokens (like tt_chain_token)
 * are attached when downloading media files.
 */
export function stripSensitiveCookies(cookieHeader) {
  if (!cookieHeader) return "";
  return cookieHeader
    .split(";")
    .map((p) => p.trim())
    .filter((p) => {
      const eqIdx = p.indexOf("=");
      if (eqIdx <= 0) return false;
      const name = p.slice(0, eqIdx).trim();
      return !SENSITIVE_COOKIE_RE.test(name);
    })
    .join("; ");
}

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function shouldRetryStatus(status) {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Performs fetch with per-hop SSRF allowlist validation on redirects,
 * timeout enforcement, scoped cookie attachment, and light retry on transient failures.
 *
 * @param {string} url
 * @param {{
 *   allowedSuffixes?: string[],
 *   headers?: Record<string, string>,
 *   authCookie?: string,
 *   ephemeralCookie?: string,
 *   method?: string,
 *   timeoutMs?: number,
 *   retries?: number,
 *   maxRedirects?: number,
 * }} [options]
 */
export async function safeFetch(url, options = {}) {
  const {
    allowedSuffixes = TIKTOK_PAGE_SUFFIXES,
    headers = {},
    authCookie = "",
    ephemeralCookie = "",
    method = "GET",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = 1,
    maxRedirects = MAX_REDIRECTS,
  } = options;

  let currentUrl = assertSafeHttpUrl(url, allowedSuffixes).toString();
  let collectedCookies = ephemeralCookie;
  let lastError;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const requestHeaders = { ...headers };
    const safeAuthCookie =
      authCookie && isTikTokAuthEligibleUrl(currentUrl) ? sanitizeCookieHeader(authCookie) : "";
    const combinedCookie = mergeCookieHeaders(collectedCookies, safeAuthCookie);
    if (combinedCookie) {
      requestHeaders.Cookie = combinedCookie;
    } else {
      delete requestHeaders.Cookie;
    }

    let response;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        response = await fetch(currentUrl, {
          method,
          headers: requestHeaders,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (shouldRetryStatus(response.status) && attempt < retries) {
          response.body?.cancel?.().catch(() => {});
          await delay(250 * (attempt + 1));
          continue;
        }
        break;
      } catch (err) {
        lastError = err;
        if (attempt >= retries) {
          throw err;
        }
        await delay(250 * (attempt + 1));
      }
    }

    if (!response) {
      throw lastError || new ApiError(502, "UPSTREAM_ERROR", "Upstream request failed");
    }

    const newCookies = extractEphemeralCookies(response.headers);
    if (newCookies) {
      collectedCookies = mergeCookieHeaders(collectedCookies, newCookies);
    }

    if (isRedirectStatus(response.status)) {
      const location = response.headers.get("location");
      response.body?.cancel?.().catch(() => {});
      if (!location) {
        throw new ApiError(502, "INVALID_REDIRECT", "Redirect response missing Location header");
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = assertSafeHttpUrl(nextUrl, allowedSuffixes).toString();
      continue;
    }

    return {
      response,
      finalUrl: currentUrl,
      ephemeralCookie: collectedCookies,
    };
  }

  throw new ApiError(502, "TOO_MANY_REDIRECTS", "Exceeded maximum redirect limit");
}

/**
 * Resolves shortened TikTok / TikTok Lite URLs safely without downloading the full page body.
 */
export async function resolveTikTokUrl(rawUrl, options = {}) {
  const { authCookie = "", timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  let currentUrl = assertSafeHttpUrl(rawUrl, TIKTOK_PAGE_SUFFIXES).toString();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const requestHeaders = webHeaders();
    if (authCookie && isTikTokAuthEligibleUrl(currentUrl)) {
      requestHeaders.Cookie = sanitizeCookieHeader(authCookie);
    }

    const response = await fetch(currentUrl, {
      method: "GET",
      headers: requestHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (isRedirectStatus(response.status)) {
      const location = response.headers.get("location");
      response.body?.cancel?.().catch(() => {});
      if (!location) break;
      const nextUrl = new URL(location, currentUrl).toString();
      // Validate each hop against TikTok domains only
      currentUrl = assertSafeHttpUrl(nextUrl, TIKTOK_PAGE_SUFFIXES).toString();
      continue;
    }

    const ephemeralCookie = extractEphemeralCookies(response.headers);
    const contentType = response.headers.get("content-type") || "";
    const html =
      response.ok && contentType.includes("text/html") ? await response.text() : null;
    if (html === null) {
      response.body?.cancel?.().catch(() => {});
    }

    return {
      finalUrl: currentUrl,
      status: response.status,
      html,
      ephemeralCookie,
    };
  }

  return {
    finalUrl: currentUrl,
    status: 200,
    html: null,
    ephemeralCookie: "",
  };
}

/**
 * Fetches a TikTok media CDN asset (never forwarding auth cookies), trying candidate URLs in order.
 */
export async function fetchMediaWithFallback(candidates, options = {}) {
  const { ephemeralCookie = "", rangeHeader = null, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const safeTokenCookie = stripSensitiveCookies(ephemeralCookie);
  const uniqueUrls = Array.from(new Set((candidates || []).filter(Boolean)));

  if (uniqueUrls.length === 0) {
    throw new ApiError(404, "MEDIA_NOT_FOUND", "No downloadable media URL available");
  }

  let lastStatus = 0;
  let lastError = null;

  for (const candidate of uniqueUrls) {
    try {
      assertSafeHttpUrl(candidate, TIKTOK_CDN_SUFFIXES);
    } catch {
      continue;
    }

    const headers = mediaHeaders();
    if (rangeHeader) {
      headers.Range = rangeHeader;
    }

    try {
      const { response, finalUrl } = await safeFetch(candidate, {
        allowedSuffixes: TIKTOK_CDN_SUFFIXES,
        headers,
        ephemeralCookie: safeTokenCookie,
        authCookie: "", // Never forward account cookies to CDN URLs
        method: "GET",
        timeoutMs,
        retries: 0,
      });

      if (response.ok || response.status === 206) {
        return { response, url: finalUrl };
      }

      lastStatus = response.status;
      response.body?.cancel?.().catch(() => {});
    } catch (err) {
      lastError = err;
    }
  }

  if (lastStatus) {
    throw new ApiError(
      502,
      "MEDIA_FETCH_FAILED",
      `Failed to fetch media from TikTok CDN (HTTP ${lastStatus})`
    );
  }

  throw new ApiError(
    502,
    "MEDIA_FETCH_FAILED",
    lastError?.message || "Failed to fetch media from TikTok CDN"
  );
}

export async function probeMediaSizeMB(url, ephemeralCookie = "", timeoutMs = 4000) {
  if (!url) return null;
  try {
    assertSafeHttpUrl(url, TIKTOK_CDN_SUFFIXES);
    const { response } = await safeFetch(url, {
      allowedSuffixes: TIKTOK_CDN_SUFFIXES,
      headers: mediaHeaders(),
      ephemeralCookie: stripSensitiveCookies(ephemeralCookie),
      authCookie: "",
      method: "HEAD",
      timeoutMs,
      retries: 0,
    });
    response.body?.cancel?.().catch(() => {});
    if (!response.ok) return null;
    const bytes = Number.parseInt(response.headers.get("content-length") || "", 10);
    if (!Number.isFinite(bytes) || bytes <= 0) return null;
    return (bytes / 1024 / 1024).toFixed(2);
  } catch {
    return null;
  }
}

export { DESKTOP_UA, MOBILE_APP_UA };
