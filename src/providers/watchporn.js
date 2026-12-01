import * as cheerio from "cheerio";

export const BASE_URL = "https://watchporn.to/";
const headers = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
  "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
};

export function normalizeUrl(input) {
  const url = new URL(input, BASE_URL);
  if (url.hostname !== "watchporn.to" && !url.hostname.endsWith(".watchporn.to")) {
    throw new Error("Please send a WatchPorn video URL.");
  }
  return url.href;
}

function playerUrl(html, key) {
  const match = html.match(new RegExp("\\b" + key + "\\s*:\\s*['\"]([^'\"]+)"));
  return match?.[1] || null;
}

function parseDuration(value = "") {
  const parts = value.trim().split(":").map(Number);
  if (!parts.length || parts.some(Number.isNaN)) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

export function parseVideoPage(html, input) {
  const url = normalizeUrl(input);
  const $ = cheerio.load(html);
  const title = $(".wp-vi__title").first().text().trim() || $('meta[property="og:title"]').attr("content") || $("title").text().trim();
  const description = $('meta[property="og:description"]').attr("content") || $('meta[name="description"]').attr("content") || "";
  const thumbnail = $('meta[property="og:image"]').attr("content") || $('meta[name="twitter:image"]').attr("content") || null;
  const meta = $(".wp-vmeta span").map((_, el) => $(el).text().trim()).get();
  const durationText = meta.find(x => /^\d{1,2}:\d{2}(?::\d{2})?$/.test(x)) || "";
  const views = meta.find(x => /views?/i.test(x)) || "";
  const models = $(".wp-castrow a[href*='/models/']").map((_, el) => $(el).text().trim()).get().filter(Boolean);
  const categories = $(".wp-chips a[href*='/categories/']").map((_, el) => $(el).text().trim()).get().filter(Boolean);
  const studio = $(".wp-studio").first().text().replace(/\s+/g, " ").trim();
  const videoUrl = playerUrl(html, "video_url");
  const hdUrl = playerUrl(html, "video_alt_url");
  if (!videoUrl) throw new Error("Could not extract a fresh MP4 URL from the WatchPorn player.");
  return {
    url, title, description, thumbnail, duration: parseDuration(durationText),
    durationText, views, models: [...new Set(models)], categories: [...new Set(categories)],
    studio, videoUrl, hdUrl, quality: hdUrl ? "1080p / 720p" : "720p",
    headers: { ...headers, referer: url }
  };
}

export async function getVideoDetails(input) {
  const url = normalizeUrl(input);
  const response = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error("WatchPorn returned HTTP " + response.status);
  return parseVideoPage(await response.text(), url);
}

export async function searchVideos(query, page = 1) {
  const url = new URL(BASE_URL);
  url.searchParams.set("q", query);
  if (page > 1) url.searchParams.set("page", String(page));
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error("Search failed: HTTP " + response.status);
  const $ = cheerio.load(await response.text());
  const seen = new Set();
  return $("a[href*='/video/']").map((_, el) => {
    const href = new URL($(el).attr("href"), BASE_URL).href;
    if (seen.has(href)) return null;
    seen.add(href);
    return { url: href, title: $(el).text().replace(/\s+/g, " ").trim() };
  }).get().filter(x => x.title);
}
