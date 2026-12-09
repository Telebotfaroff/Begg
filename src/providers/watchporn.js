import * as cheerio from "cheerio";

export const BASE_URL = "https://watchporn.to/";
const headers = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
  "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
};
const allowedHosts = new Set(["watchporn.to", "www.watchporn.to"]);

export function normalizeUrl(input) {
  const url = new URL(input, BASE_URL);
  if (!allowedHosts.has(url.hostname.toLowerCase())) throw new Error("This URL is not from WatchPorn.");
  return url.href;
}
function playerUrl(html, key) {
  const match = html.match(new RegExp("\\b" + key + "\\s*:\\s*['\\\"]([^'\\\"]+)"));
  return match?.[1] || null;
}
function parseDuration(value = "") {
  const parts = String(value).trim().split(":").map(Number);
  if (!parts.length || parts.some(Number.isNaN)) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}
function cardVideos(html, pageUrl) {
  const $ = cheerio.load(html), videos = [], seen = new Set();
  $("a[href*='/video/']").each((_, element) => {
    const link = $(element), href = link.attr("href") || "";
    let url;
    try { url = new URL(href, pageUrl).href; } catch { return; }
    if (!allowedHosts.has(new URL(url).hostname) || seen.has(url)) return;
    const card = link.closest(".wp-item, .wp-video, .video-item, .thumb, article, li").length
      ? link.closest(".wp-item, .wp-video, .video-item, .thumb, article, li") : link;
    const image = card.find("img").first();
    const title = link.attr("title") || card.find(".wp-vi__title, .title, .name").first().text().trim() || image.attr("alt") || link.text().trim();
    if (!title) return;
    seen.add(url);
    const durationText = card.find(".wp-vmeta span, .duration, .time").map((__, el) => $(el).text().trim()).get()
      .find(value => /^\d{1,2}:\d{2}(?::\d{2})?$/.test(value)) || "";
    const thumbnail = image.attr("data-src") || image.attr("data-lazy-src") || image.attr("data-original") || image.attr("data-webp") || image.attr("src") || (image.attr("srcset") || "").split(",")[0].trim().split(/\s+/)[0] || "";
    videos.push({ id: url.match(/\/video\/([^/?#]+)/)?.[1] || url, url, title,
      duration: durationText, durationSeconds: parseDuration(durationText),
      thumbnail: thumbnail ? new URL(thumbnail, pageUrl).href : "" });
  });
  return videos;
}
function pagination($, pageUrl) {
  const next = $('a[rel="next"], .pagination a.next, .pagination a[aria-label*="Next"], a.next').first().attr("href");
  if (next) { try { return new URL(next, pageUrl).href; } catch {} }
  return "";
}
export function parseVideoPage(html, input) {
  const url = normalizeUrl(input), $ = cheerio.load(html);
  const title = $(".wp-vi__title").first().text().trim() || $('meta[property="og:title"]').attr("content") || $("title").text().trim();
  const description = $('meta[property="og:description"]').attr("content") || $('meta[name="description"]').attr("content") || "";
  const thumbnail = $('meta[property="og:image"]').attr("content") || $('meta[name="twitter:image"]').attr("content") || $("video").attr("poster") || "";
  const meta = $(".wp-vmeta span").map((_, el) => $(el).text().trim()).get();
  const durationText = meta.find(x => /^\d{1,2}:\d{2}(?::\d{2})?$/.test(x)) || "";
  const views = meta.find(x => /views?/i.test(x)) || "";
  const models = $(".wp-castrow a[href*='/models/']").map((_, el) => $(el).text().trim()).get().filter(Boolean);
  const categories = $(".wp-chips a[href*='/categories/']").map((_, el) => $(el).text().trim()).get().filter(Boolean);
  const studio = $(".wp-studio").first().text().replace(/\s+/g, " ").trim();
  const videoUrl = playerUrl(html, "video_url"), hdUrl = playerUrl(html, "video_alt_url");
  if (!videoUrl) throw new Error("Could not extract a fresh MP4 URL from the WatchPorn player.");
  return { url, title, description, thumbnail: thumbnail ? new URL(thumbnail, url).href : "",
    duration: parseDuration(durationText), durationText, views,
    models: [...new Set(models)], categories: [...new Set(categories)], studio,
    videoUrl: new URL(videoUrl, url).href, hdUrl: hdUrl ? new URL(hdUrl, url).href : "",
    quality: hdUrl ? "1080p / 720p" : "720p", headers: { ...headers, referer: url } };
}
export class WatchPornProvider {
  constructor() { this.pageCursors = new Map(); }
  async search(query, page = 1, limit = 10) {
    const url = new URL(BASE_URL);
    url.searchParams.set("q", String(query || "").trim());
    if (page > 1) url.searchParams.set("page", String(page));
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error("WatchPorn search failed: HTTP " + response.status);
    const html = await response.text(), videos = cardVideos(html, url.href).slice(0, limit);
    return { query, page, total: null, videos, sourceUrl: url.href };
  }
  async collectPage(pageUrl, page = 1, limit = 10) {
    const base = normalizeUrl(pageUrl), parsed = new URL(base);
    if (/\/video\//i.test(parsed.pathname)) throw new Error("Send a WatchPorn category, model or listing page URL, not an individual video URL.");
    const keyUrl = new URL(base);
    keyUrl.searchParams.delete("page");
    const key = keyUrl.href;
    const target = page > 1 ? (this.pageCursors.get(key)?.get(page) || (() => {
      const fallback = new URL(key); fallback.searchParams.set("page", String(page)); return fallback.href;
    })()) : base;
    const response = await fetch(target, { headers, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error("WatchPorn collection returned HTTP " + response.status);
    const html = await response.text(), $ = cheerio.load(html);
    const videos = cardVideos(html, target).slice(0, limit);
    const nextUrl = pagination($, target);
    if (!this.pageCursors.has(key)) this.pageCursors.set(key, new Map());
    if (nextUrl) this.pageCursors.get(key).set(page + 1, nextUrl);
    return { page, total: null, videos, hasNext: !!nextUrl || videos.length > 0, nextUrl, sourceUrl: target };
  }
  async getVideo(video) {
    const url = normalizeUrl(video.url);
    const response = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(45000) });
    if (!response.ok) throw new Error("WatchPorn video page returned HTTP " + response.status);
    const parsed = parseVideoPage(await response.text(), url);
    return { ...video, ...parsed, thumbnail: parsed.thumbnail || video.thumbnail || "", directUrl: parsed.hdUrl || parsed.videoUrl, hlsUrl: "",
      durationSeconds: parsed.duration, referer: url,
      // Use the same direct MP4 + range-aware aria2 path as the known-good source branches.
      // Keep Referer separate; the downloader adds it exactly once for each HTTP client.
      httpHeaders: { "User-Agent": headers["user-agent"], "Accept": headers.accept },
      downloadConnections: Math.max(1, Math.min(16, Number(process.env.WATCHPORN_DOWNLOAD_CONNECTIONS || process.env.DOWNLOAD_CONNECTIONS || 16))),
      downloadStrategy: "aria2" };
  }
}
export const watchPorn = new WatchPornProvider();
