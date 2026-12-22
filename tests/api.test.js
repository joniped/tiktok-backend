import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import handler from "../api/download.js";
import {
  extractScriptJson,
  normalizeMediaItem,
  parsePlaylistFromHtml,
  parseVideoFromHtml,
} from "../lib/extractors.js";
import {
  extractTikTokUrl,
  isTikTokAuthEligibleUrl,
  isTikTokCdnUrl,
  parseTikTokTarget,
  sanitizeFilename,
  stripWatermarkSegment,
} from "../lib/url.js";

const originalFetch = globalThis.fetch;
const originalCookie = process.env.TIKTOK_COOKIE;
const originalAllowedOrigin = process.env.ALLOWED_ORIGIN;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalCookie === undefined) delete process.env.TIKTOK_COOKIE;
  else process.env.TIKTOK_COOKIE = originalCookie;
  if (originalAllowedOrigin === undefined) delete process.env.ALLOWED_ORIGIN;
  else process.env.ALLOWED_ORIGIN = originalAllowedOrigin;
});

function createMockRes() {
  const headers = new Map();
  const chunks = [];
  let jsonBody;
  let sentBody;
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  res.statusCode = 200;
  res.headersSent = false;
  res.setHeader = (key, val) => {
    headers.set(key.toLowerCase(), val);
  };
  res.getHeader = (key) => headers.get(key.toLowerCase());
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    jsonBody = body;
    res.headersSent = true;
    res.end();
    return res;
  };
  res.send = (body) => {
    sentBody = body;
    res.headersSent = true;
    res.end();
    return res;
  };
  res.getHeadersMap = () => headers;
  res.getJson = () => jsonBody;
  res.getSentBuffer = () => (sentBody !== undefined ? Buffer.from(sentBody) : Buffer.concat(chunks));
  return res;
}

function makeUniversalHtml(scope) {
  return `<!doctype html><html><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
    __DEFAULT_SCOPE__: scope,
  })}</script></body></html>`;
}

function makeWebVideoItem(overrides = {}) {
  return {
    id: "7450000000000000001",
    desc: "Sample web video #drama",
    createTime: 1735000000,
    locationCreated: "NG",
    author: {
      uniqueId: "creator_one",
      nickname: "Creator One",
      avatarLarger: "https://p16-sign-va.tiktokcdn.com/avatar.jpeg",
      verified: true,
      privateAccount: false,
    },
    stats: {
      diggCount: 1500,
      playCount: 2500000,
      commentCount: 42,
      shareCount: 12,
      collectCount: 99,
    },
    video: {
      duration: 45,
      cover: "https://p16-sign-va.tiktokcdn.com/cover.jpeg",
      playAddr: "https://v16-webapp-prime.tiktok.com/video/tos/playwm/default.mp4",
      downloadAddr: "https://v16-webapp-prime.tiktok.com/video/tos/download_wm.mp4",
      bitrateInfo: [
        {
          Bitrate: 500000,
          GearName: "lower_540_0",
          QualityType: 20,
          CodecType: "h264",
          PlayAddr: {
            Width: 540,
            Height: 960,
            DataSize: 1024000,
            UrlList: ["https://v16-webapp-prime.tiktok.com/video/low.mp4"],
          },
        },
        {
          Bitrate: 1800000,
          GearName: "normal_1080_0",
          QualityType: 10,
          CodecType: "h264",
          PlayAddr: {
            Width: 1080,
            Height: 1920,
            DataSize: 4096000,
            UrlList: [
              "https://v16-webapp-prime.tiktok.com/video/hd_primary.mp4",
              "https://v19-webapp-prime.tiktok.com/video/hd_backup.mp4",
            ],
          },
        },
      ],
      subtitleInfos: [
        {
          LanguageCodeName: "eng-US",
          Format: "webvtt",
          Url: "https://v16-webapp-prime.tiktok.com/subs/en.vtt",
        },
      ],
    },
    music: {
      id: "8888888888",
      title: "Original Sound",
      authorName: "Creator One",
      duration: 45,
      playUrl: "https://sf16-ies-music-va.tiktokcdn.com/obj/music.mp3",
      coverLarge: "https://p16-sign-va.tiktokcdn.com/music_cover.jpeg",
    },
    ...overrides,
  };
}

describe("URL extraction, classification, and SSRF protections", () => {
  it("extracts the content URL from TikTok Lite share text and skips /tiktoklite promo links", () => {
    const shareText =
      "(https://vm.tiktok.com/ZMHvHyBNu6muG-utTgV/ Yeh post TikTok Lite se share ki gayi hai. Download: https://www.tiktok.com/tiktoklite)!";
    assert.equal(
      extractTikTokUrl(shareText),
      "https://vm.tiktok.com/ZMHvHyBNu6muG-utTgV/"
    );
  });

  it("supports lite.tiktok.com/t/ short URLs", () => {
    const url = extractTikTokUrl("Watch this https://lite.tiktok.com/t/ZS98bbXvmGFNr!");
    assert.equal(url, "https://lite.tiktok.com/t/ZS98bbXvmGFNr");
    const target = parseTikTokTarget(url);
    assert.equal(target.source, "lite");
  });

  it("rejects non-TikTok, IP, localhost, credentialed, and non-HTTP URLs", () => {
    for (const bad of [
      "file:///etc/passwd",
      "http://127.0.0.1/video/123",
      "http://169.254.169.254/latest/meta-data/",
      "https://evil.com/@user/video/1234567890",
      "https://user:pass@www.tiktok.com/@user/video/1234567890",
      "https://tiktok.com.evil.com/@user/video/1234567890",
      "javascript:alert(1)",
    ]) {
      assert.throws(() => extractTikTokUrl(bad));
    }
  });

  it("returns explicit error for PineDrama standalone links", () => {
    assert.throws(
      () => extractTikTokUrl("https://www.pinedrama.com/drama/123456"),
      (err) => err.statusCode === 422 && err.code === "UNSUPPORTED_PLATFORM"
    );
  });

  it("parses web, photo, mobile, embed, player, i18n, query-param, playlist, collection, and series URLs", () => {
    assert.deepEqual(
      {
        ...parseTikTokTarget("https://www.tiktok.com/@alice/video/7450000000000000001"),
      },
      {
        kind: "video",
        id: "7450000000000000001",
        username: "alice",
        canonicalUrl: "https://www.tiktok.com/@alice/video/7450000000000000001",
        source: "web",
      }
    );

    assert.equal(
      parseTikTokTarget("https://www.tiktok.com/@alice/photo/7450000000000000002").kind,
      "photo"
    );
    assert.equal(
      parseTikTokTarget("https://m.tiktok.com/v/7450000000000000003.html").id,
      "7450000000000000003"
    );
    assert.equal(
      parseTikTokTarget("https://www.tiktok.com/embed/v2/7450000000000000004?lang=en-US").id,
      "7450000000000000004"
    );
    assert.equal(
      parseTikTokTarget("https://www.tiktok.com/player/v1/7450000000000000005").id,
      "7450000000000000005"
    );
    assert.equal(
      parseTikTokTarget("https://www.tiktok.com/i18n/share/video/7450000000000000006").id,
      "7450000000000000006"
    );
    assert.equal(
      parseTikTokTarget("https://www.tiktok.com/share?item_id=7450000000000000007").id,
      "7450000000000000007"
    );
    assert.equal(
      parseTikTokTarget("https://www.tiktok.com/@studio/playlist/Short-Drama-7452028355702639390").kind,
      "playlist"
    );
    assert.equal(
      parseTikTokTarget("https://www.tiktok.com/@studio/collection/Favorites-7452028355702639391").kind,
      "collection"
    );
    assert.equal(
      parseTikTokTarget("https://www.tiktok.com/series/7452028355702639392").kind,
      "series"
    );
  });

  it("only allows auth cookies on exact TikTok HTTPS API/web hosts, never CDN hosts", () => {
    assert.equal(isTikTokAuthEligibleUrl("https://www.tiktok.com/@a/video/123"), true);
    assert.equal(isTikTokAuthEligibleUrl("https://api16-normal-c-useast1a.tiktokv.com/aweme/v1/multi/aweme/detail/"), true);
    assert.equal(isTikTokAuthEligibleUrl("http://www.tiktok.com/@a/video/123"), false);
    assert.equal(isTikTokAuthEligibleUrl("https://v16-webapp-prime.tiktok.com/video/123.mp4"), false);
    assert.equal(isTikTokAuthEligibleUrl("https://p16-sign-va.tiktokcdn.com/img.jpg"), false);
    assert.equal(isTikTokCdnUrl("https://v16-webapp-prime.tiktok.com/video/123.mp4"), true);
    assert.equal(isTikTokCdnUrl("https://evil.example/video.mp4"), false);
  });

  it("rewrites only the /playwm/ path segment and sanitizes filenames", () => {
    assert.equal(
      stripWatermarkSegment("https://v16-webapp-prime.tiktok.com/aweme/v1/playwm/?video_id=playwm_abc"),
      "https://v16-webapp-prime.tiktok.com/aweme/v1/play/?video_id=playwm_abc"
    );
    assert.equal(sanitizeFilename(`bad"name;..\\test`), "bad_name_.._test");
  });
});

describe("Extractors", () => {
  it("extracts web hydration JSON without mutating bitrateInfo", () => {
    const item = makeWebVideoItem();
    const html = makeUniversalHtml({
      "webapp.video-detail": { statusCode: 0, itemInfo: { itemStruct: item } },
    });
    const parsed = parseVideoFromHtml(html, item.id, false);
    assert.equal(parsed.media.kind, "video");
    assert.equal(parsed.media.duration, 45);
    assert.equal(parsed.media.duration_ms, 45000);
    assert.equal(parsed.media.video.hd, "https://v16-webapp-prime.tiktok.com/video/hd_primary.mp4");
    assert.equal(parsed.media.video.noWatermark, "https://v16-webapp-prime.tiktok.com/video/tos/play/default.mp4");
    assert.equal(parsed.media.subtitles.length, 1);
    assert.equal(item.video.bitrateInfo[0].GearName, "lower_540_0");
  });

  it("normalizes legacy SIGI_STATE and mobile API durations properly", () => {
    const item = makeWebVideoItem({ id: "7450000000000000099" });
    const sigiHtml = `<script id="SIGI_STATE" type="application/json">${JSON.stringify({
      ItemModule: { [item.id]: item },
    })}</script>`;
    assert.ok(extractScriptJson(sigiHtml, "SIGI_STATE"));
    assert.equal(parseVideoFromHtml(sigiHtml, item.id).media.extraction_source, "sigi_state");

    const mobile = normalizeMediaItem(
      {
        aweme_id: "7450000000000000100",
        desc: "Mobile item",
        region: "US",
        author: { unique_id: "mob_user", nickname: "Mob" },
        statistics: { digg_count: 10, play_count: 1000, comment_count: 1, share_count: 2 },
        video: {
          duration: 15500,
          play_addr: { url_list: ["https://v16-webapp-prime.tiktok.com/aweme/v1/playwm/?x=1"] },
        },
      },
      "mobile_api"
    );
    assert.equal(mobile.duration, 15.5);
    assert.equal(mobile.duration_ms, 15500);
    assert.equal(mobile.video.noWatermark, "https://v16-webapp-prime.tiktok.com/aweme/v1/play/?x=1");
  });

  it("parses public drama/playlist pages", () => {
    const html = makeUniversalHtml({
      "webapp.playlist-detail": {
        statusCode: 0,
        mixInfo: {
          id: "7452028355702639390",
          name: "CEO Secret Drama",
          videoCount: 2,
          creator: { uniqueId: "drama_hub", nickname: "Drama Hub" },
        },
        itemList: [
          {
            id: "7452028355702630001",
            desc: "Episode 1",
            author: { uniqueId: "drama_hub" },
            video: { duration: 60, cover: "https://p16-sign-va.tiktokcdn.com/ep1.jpg" },
          },
          {
            id: "7452028355702630002",
            desc: "Episode 2",
            author: { uniqueId: "drama_hub" },
            isPaid: true,
            video: { duration: 65 },
          },
        ],
      },
    });
    const target = parseTikTokTarget("https://www.tiktok.com/@drama_hub/playlist/CEO-7452028355702639390");
    const { playlist } = parsePlaylistFromHtml(html, target, false);
    assert.equal(playlist.title, "CEO Secret Drama");
    assert.equal(playlist.episodes.length, 2);
    assert.equal(playlist.episodes[0].is_paid, false);
    assert.ok(playlist.episodes[0].download_endpoint);
    assert.equal(playlist.episodes[1].is_paid, true);
    assert.equal(playlist.episodes[1].download_endpoint, null);
  });
});

describe("API handler integration", () => {
  it("handles CORS preflight OPTIONS and rejects unsupported HTTP methods", async () => {
    const optRes = createMockRes();
    await handler({ method: "OPTIONS", headers: {}, query: {} }, optRes);
    assert.equal(optRes.statusCode, 204);
    assert.equal(optRes.getHeader("access-control-allow-origin"), "*");

    const delRes = createMockRes();
    await handler({ method: "DELETE", headers: {}, query: {} }, delRes);
    assert.equal(delRes.statusCode, 405);
    assert.equal(delRes.getJson().code, "METHOD_NOT_ALLOWED");
  });

  it("blocks redirects to non-TikTok hosts (SSRF guard)", async () => {
    globalThis.fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data/" },
      });

    const res = createMockRes();
    await handler(
      {
        method: "GET",
        headers: {},
        query: { url: "https://vm.tiktok.com/ZMtest/" },
      },
      res
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.getJson().code, "UNSUPPORTED_HOST");
  });

  it("resolves a TikTok Lite short link, preserves source='lite', and returns normalized metadata", async () => {
    const item = makeWebVideoItem({
      mixInfo: { id: "7452028355702639390", name: "Mini Drama S1", statis: { total: 10, current_episode: 3 } },
    });
    const html = makeUniversalHtml({
      "webapp.video-detail": { statusCode: 0, itemInfo: { itemStruct: item } },
    });

    globalThis.fetch = async (url, init = {}) => {
      if (url === "https://lite.tiktok.com/t/ZS98bbXvmGFNr") {
        return new Response(null, {
          status: 301,
          headers: {
            Location: "https://www.tiktok.com/@creator_one/video/7450000000000000001",
          },
        });
      }
      if (url.startsWith("https://www.tiktok.com/@creator_one/video/")) {
        return new Response(html, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "set-cookie": "tt_chain_token=ephemeral123; Path=/; HttpOnly",
          },
        });
      }
      if (init.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { "content-length": "4194304" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const res = createMockRes();
    await handler(
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { url: "Check out this drama https://lite.tiktok.com/t/ZS98bbXvmGFNr" },
      },
      res
    );

    assert.equal(res.statusCode, 200);
    const body = res.getJson();
    assert.equal(body.status, true);
    assert.equal(body.source, "lite");
    assert.equal(body.type, "video");
    assert.equal(body.size_mb, "4.00");
    assert.equal(body.drama.id, "7452028355702639390");
    assert.equal(body.drama.title, "Mini Drama S1");
    assert.equal(body.stats.likes, "1.5K");
    assert.equal(body.stats.raw.likes, 1500);
    assert.equal(body.extraction_source, "web_hydration");
  });

  it("returns 403 PRIVATE_VIDEO without cookie and ignores query-param cookie", async () => {
    const seenCookies = [];
    const privateHtml = makeUniversalHtml({
      "webapp.video-detail": { statusCode: 10222, statusMsg: "item is private" },
    });

    globalThis.fetch = async (url, init = {}) => {
      seenCookies.push({ url, cookie: init.headers?.Cookie || "" });
      return new Response(privateHtml, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };

    const res = createMockRes();
    await handler(
      {
        method: "GET",
        headers: {},
        query: {
          url: "https://www.tiktok.com/@owner/video/7450000000000000001",
          cookie: "sessionid=should_not_be_used",
        },
      },
      res
    );

    assert.equal(res.statusCode, 403);
    assert.equal(res.getJson().code, "PRIVATE_VIDEO");
    assert.equal(seenCookies[0].cookie, "");
  });

  it("sends X-TikTok-Cookie only to www.tiktok.com, never to media CDN, and streams with 403 fallback + Range", async () => {
    const item = makeWebVideoItem({ privateItem: true });
    const html = makeUniversalHtml({
      "webapp.video-detail": { statusCode: 0, itemInfo: { itemStruct: item } },
    });
    const requests = [];

    globalThis.fetch = async (url, init = {}) => {
      requests.push({ url, cookie: init.headers?.Cookie || "", range: init.headers?.Range || "" });
      if (url.startsWith("https://www.tiktok.com/")) {
        return new Response(html, {
          status: 200,
          headers: {
            "content-type": "text/html",
            "set-cookie": "tt_chain_token=cdn_tok; Path=/; HttpOnly",
          },
        });
      }
      if (url.includes("hd_primary.mp4")) {
        return new Response("Forbidden", { status: 403 });
      }
      if (url.includes("hd_backup.mp4")) {
        return new Response(Buffer.from("FAKE_MP4_BYTES"), {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-length": "13",
            "content-range": "bytes 0-12/13",
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const res = createMockRes();
    await handler(
      {
        method: "GET",
        headers: {
          "x-tiktok-cookie": "sessionid=owner_secret_session",
          range: "bytes=0-12",
        },
        query: {
          url: "https://www.tiktok.com/@creator_one/video/7450000000000000001",
          download: "true",
        },
      },
      res
    );

    assert.equal(res.statusCode, 206);
    assert.equal(res.getHeader("content-range"), "bytes 0-12/13");
    assert.equal(res.getSentBuffer().toString("utf8"), "FAKE_MP4_BYTES");

    const pageReq = requests.find((r) => r.url.startsWith("https://www.tiktok.com/"));
    const cdnReqs = requests.filter((r) => r.url.includes("tiktok.com/video/"));
    assert.match(pageReq.cookie, /sessionid=owner_secret_session/);
    assert.equal(cdnReqs.length, 2);
    for (const cdnReq of cdnReqs) {
      assert.doesNotMatch(cdnReq.cookie, /sessionid/);
      assert.match(cdnReq.cookie, /tt_chain_token=cdn_tok/);
      assert.equal(cdnReq.range, "bytes=0-12");
    }
  });

  it("handles photo slideshows, bounds-checks index, and supports audio download", async () => {
    const photoItem = {
      id: "7450000000000000055",
      desc: "Photo slideshow",
      locationCreated: "GB",
      author: { uniqueId: "photo_user", nickname: "Photo User" },
      stats: { diggCount: 5, playCount: 20, commentCount: 1, share_count: 0 },
      imagePost: {
        images: [
          { imageURL: { urlList: ["https://p16-sign-va.tiktokcdn.com/slide0.webp"] }, imageWidth: 1080, imageHeight: 1920 },
          { imageURL: { urlList: ["https://p16-sign-va.tiktokcdn.com/slide1.webp"] }, imageWidth: 1080, imageHeight: 1920 },
        ],
      },
      music: {
        id: "777",
        title: "Slide Audio",
        playUrl: "https://sf16-ies-music-va.tiktokcdn.com/obj/slide.mp3",
      },
    };
    const html = makeUniversalHtml({
      "webapp.video-detail": { statusCode: 0, itemInfo: { itemStruct: photoItem } },
    });

    globalThis.fetch = async (url, init = {}) => {
      if (url.startsWith("https://www.tiktok.com/")) {
        return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
      }
      if (init.method === "HEAD") {
        return new Response(null, { status: 200, headers: { "content-length": "524288" } });
      }
      if (url.endsWith("slide.mp3")) {
        return new Response(Buffer.from("MP3DATA"), { status: 200, headers: { "content-type": "audio/mpeg" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const metaRes = createMockRes();
    await handler(
      {
        method: "GET",
        headers: {},
        query: { url: "https://www.tiktok.com/@photo_user/photo/7450000000000000055" },
      },
      metaRes
    );
    assert.equal(metaRes.statusCode, 200);
    assert.equal(metaRes.getJson().type, "images");
    assert.equal(metaRes.getJson().total_images, 2);
    assert.equal(metaRes.getJson().music.size_mb, "0.50");

    const badIdxRes = createMockRes();
    await handler(
      {
        method: "GET",
        headers: {},
        query: { url: "https://www.tiktok.com/@photo_user/photo/7450000000000000055", download: "true", index: "5" },
      },
      badIdxRes
    );
    assert.equal(badIdxRes.statusCode, 400);
    assert.equal(badIdxRes.getJson().code, "INVALID_INDEX");

    const audioRes = createMockRes();
    await handler(
      {
        method: "GET",
        headers: {},
        query: { url: "https://www.tiktok.com/@photo_user/photo/7450000000000000055", download: "true", type: "audio" },
      },
      audioRes
    );
    assert.equal(audioRes.statusCode, 200);
    assert.equal(audioRes.getHeader("content-type"), "audio/mpeg");
    assert.equal(audioRes.getSentBuffer().toString("utf8"), "MP3DATA");
  });

  it("falls back to mobile aweme API when web HTML fails, and handles empty 200 with oEmbed metadata", async () => {
    // Case 1: Web returns 403, mobile API succeeds
    globalThis.fetch = async (url) => {
      if (url.startsWith("https://www.tiktok.com/")) {
        return new Response("blocked", { status: 403 });
      }
      if (url.includes("/aweme/v1/multi/aweme/detail/")) {
        return new Response(
          JSON.stringify({
            aweme_details: [
              {
                aweme_id: "7450000000000000200",
                desc: "From mobile API",
                region: "CA",
                author: { unique_id: "mob", nickname: "Mob" },
                statistics: { digg_count: 2000, play_count: 5000 },
                video: {
                  duration: 12000,
                  play_addr: { url_list: ["https://v16-webapp-prime.tiktok.com/aweme/v1/play/?a=1"] },
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(null, { status: 404 });
    };

    const okRes = createMockRes();
    await handler(
      { method: "GET", headers: {}, query: { url: "https://www.tiktok.com/@mob/video/7450000000000000200" } },
      okRes
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.getJson().extraction_source, "mobile_api");
    assert.equal(okRes.getJson().duration, 12);

    // Case 2: Web blocked, mobile API returns empty 200, oEmbed returns metadata
    globalThis.fetch = async (url) => {
      if (url.includes("/oembed?")) {
        return new Response(
          JSON.stringify({ title: "Public Video", author_name: "Creator" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/aweme/v1/multi/aweme/detail/")) {
        return new Response("", { status: 200 });
      }
      return new Response("<html>captcha</html>", { status: 200, headers: { "content-type": "text/html" } });
    };

    const fallbackRes = createMockRes();
    await handler(
      { method: "GET", headers: {}, query: { url: "https://www.tiktok.com/@mob/video/7450000000000000201" } },
      fallbackRes
    );
    assert.equal(fallbackRes.statusCode, 502);
    assert.equal(fallbackRes.getJson().code, "MEDIA_EXTRACTION_FAILED");
    assert.equal(fallbackRes.getJson().details.partial_metadata.title, "Public Video");
  });

  it("rejects paid TikTok Series with 402 PAID_CONTENT", async () => {
    const html = makeUniversalHtml({
      "webapp.series-detail": {
        statusCode: 0,
        seriesInfo: { id: "7452028355702639392", title: "Paid Drama", isPaid: true, videoCount: 1 },
        itemList: [{ id: "7452028355702639999", title: "Locked Ep 1", isPaid: true }],
      },
    });
    globalThis.fetch = async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } });

    const res = createMockRes();
    await handler(
      { method: "GET", headers: {}, query: { url: "https://www.tiktok.com/series/7452028355702639392" } },
      res
    );
    assert.equal(res.statusCode, 402);
    assert.equal(res.getJson().code, "PAID_CONTENT");
  });

  it("streams a free episode from a drama playlist and rejects paid episodes", async () => {
    const playlistHtml = makeUniversalHtml({
      "webapp.playlist-detail": {
        statusCode: 0,
        mixInfo: {
          id: "7452028355702639390",
          name: "Public Mini Drama",
          videoCount: 2,
          creator: { uniqueId: "drama_hub" },
        },
        itemList: [
          {
            id: "7450000000000000001",
            desc: "Episode 1",
            author: { uniqueId: "creator_one" },
            video: { duration: 45 },
          },
          {
            id: "7450000000000000002",
            desc: "Episode 2 (Paid)",
            author: { uniqueId: "creator_one" },
            isPaid: true,
          },
        ],
      },
    });
    const epHtml = makeUniversalHtml({
      "webapp.video-detail": { statusCode: 0, itemInfo: { itemStruct: makeWebVideoItem() } },
    });

    globalThis.fetch = async (url) => {
      if (url.includes("/playlist/")) {
        return new Response(playlistHtml, { status: 200, headers: { "content-type": "text/html" } });
      }
      if (url.includes("/video/7450000000000000001")) {
        return new Response(epHtml, { status: 200, headers: { "content-type": "text/html" } });
      }
      if (url.includes("hd_primary.mp4")) {
        return new Response(Buffer.from("EP1_BYTES"), { status: 200, headers: { "content-type": "video/mp4" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const epRes = createMockRes();
    await handler(
      {
        method: "GET",
        headers: {},
        query: {
          url: "https://www.tiktok.com/@drama_hub/playlist/Public-Mini-Drama-7452028355702639390",
          download: "true",
          index: "0",
        },
      },
      epRes
    );
    assert.equal(epRes.statusCode, 200);
    assert.equal(epRes.getSentBuffer().toString("utf8"), "EP1_BYTES");

    const paidRes = createMockRes();
    await handler(
      {
        method: "GET",
        headers: {},
        query: {
          url: "https://www.tiktok.com/@drama_hub/playlist/Public-Mini-Drama-7452028355702639390",
          download: "true",
          index: "1",
        },
      },
      paidRes
    );
    assert.equal(paidRes.statusCode, 402);
    assert.equal(paidRes.getJson().code, "PAID_CONTENT");
  });
});
