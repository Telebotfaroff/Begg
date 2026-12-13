import axios from "axios";
import * as cheerio from "cheerio";

const BASE = "https://www.justporn.com/";
const http = axios.create({
  baseURL: BASE, timeout: 35000, maxRedirects: 5,
  headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36", "Accept-Language": "en-US,en;q=0.9" }
});

function absolute(value) {
  if (!value) return "";
  try { return new URL(value, BASE).toString(); } catch { return ""; }
}

function durationSeconds(value) {
  if (!value) return 0;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  const iso = raw.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (iso) return Number(iso[1] || 0) * 3600 + Number(iso[2] || 0) * 60 + Number(iso[3] || 0);
  const parts = raw.split(":").map(Number);
  return parts.length >= 2 && parts.every(Number.isFinite) ? parts.reduce((n, part) => n * 60 + part, 0) : 0;
}

function displayDuration(value) {
  const seconds = durationSeconds(value);
  if (!seconds) return String(value || "");
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function extractObjectAfter(html, marker) {
  const at = html.indexOf(marker);
  const start = at < 0 ? -1 : html.indexOf("{", at + marker.length);
  if (start < 0) return null;
  let depth = 0, quote = null, escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "{") depth++;
    if (ch === "}" && --depth === 0) return html.slice(start, i + 1);
  }
  return null;
}

function jsString(objectText, key) {
  if (!objectText) return "";
  const single = objectText.match(new RegExp(key + "\\s*:\\s*'([^']*)'"));
  const double = objectText.match(new RegExp(key + '\\s*:\\s*"([^"]*)"'));
  return single?.[1] || double?.[1] || "";
}

function parseCards(html, limit = 50) {
  const $ = cheerio.load(html), videos = [], seen = new Set();
  $("a[href*='/video/']").each((_, anchor) => {
    const link = $(anchor), href = link.attr("href") || "", id = href.match(/\/video\/(\d+)/)?.[1];
    if (!id || seen.has(id)) return;
    seen.add(id);
    const card = link.closest(".thumb"), image = card.find("img").first();
    const duration = card.find(".item-bottom .time, .time").first().text().trim();
    const thumbnail = image.attr("data-webp") || image.attr("data-original") || image.attr("data-lazy-src") || image.attr("data-src") || image.attr("src") || (image.attr("srcset") || "").split(",")[0].trim().split(/\s+/)[0] || "";
    videos.push({
      id, url: absolute(href),
      title: link.attr("title") || card.find(".title").first().text().trim() || image.attr("alt") || "Untitled video",
      duration: displayDuration(duration), durationSeconds: durationSeconds(duration),
      uploader: card.find(".jp-mn, .model, .username").first().text().trim(),
      thumbnail: absolute(thumbnail), raw: { id, href, duration }
    });
  });
  return videos.slice(0, Math.max(1, Number(limit) || 50));
}

function parseJsonLd(html) {
  const $ = cheerio.load(html);
  for (const node of $('script[type="application/ld+json"]').toArray()) {
    try {
      const value = JSON.parse($(node).text());
      const list = Array.isArray(value) ? value : [value];
      const found = list.find(item => item && (item["@type"] === "VideoObject" || (Array.isArray(item["@type"]) && item["@type"].includes("VideoObject"))));
      if (found) return found;
    } catch {}
  }
  return {};
}

function extractFlashvars(html) {
  const objectText = extractObjectAfter(html, "var flashvars");
  const keys = ["video_id", "video_title", "video_categories", "video_tags", "video_models",
    "video_url", "video_url_text", "video_url_size", "video_alt_url", "video_alt_url_text",
    "video_alt_url_size", "video_alt_url2", "video_alt_url2_text", "video_alt_url2_size",
    "preview_url", "preview_url1", "preview_url2", "preview_url3", "player_width", "player_height"];
  return Object.fromEntries(keys.map(key => [key, jsString(objectText, key)]));
}

function parseDirectory(html, kind) {
  const $ = cheerio.load(html);
  const selector = kind === "models" ? '.thumb.item a[href*="/models/"]' : '.thumb.item a[href*="/categories/"]';
  const entries = [], seen = new Set();
  $(selector).each((_, anchor) => {
    const link = $(anchor), href = absolute(link.attr("href"));
    if (!href || href.endsWith("/models/") || href.endsWith("/categories/") || seen.has(href)) return;
    seen.add(href);
    const card = link.closest(".thumb");
    const title = link.attr("title") || card.find(".title").first().text().trim() || link.text().trim();
    const image = card.find("img").first();
    const count = card.find(".thumb-item").first().text().trim();
    entries.push({ title: title.replace(/\s+/g, " ").trim(), url: href,
      thumbnail: absolute(image.attr("data-original") || image.attr("src") || ""),
      count: count.replace(/\s+/g, " ").trim() });
  });
  return entries;
}

function paginationInfo($, currentUrl) {
  const links = $(".pagination a[href]").toArray().map(a => ({
    href: absolute($(a).attr("href")), text: $(a).text().trim(), cls: ($(a).attr("class") || "")
  }));
  const next = links.find(x => /next/i.test(x.cls) && x.href && !x.href.endsWith("#"));
  const numbered = links.filter(x => /^\d+$/.test(x.text));
  const current = numbered.find(x => x.cls.includes("active"))?.text;
  const max = numbered.reduce((n, x) => Math.max(n, Number(x.text) || 0), Number(current) || 1);
  return { nextUrl: next?.href || numbered.find(x => Number(x.text) > (Number(current) || 1))?.href || "", maxPage: max };
}

export class JustPornProvider {
  async getDirectory(kind = "categories") {
    const type = kind === "models" ? "models" : "categories";
    const response = await http.get(type + "/");
    const entries = parseDirectory(String(response.data), type);
    return { kind: type, entries, sourceUrl: response.request?.res?.responseUrl || absolute(type + "/") };
  }

  async getCollection(kind, url, page = 1, limit = 50) {
    const type = ["models", "categories", "sites"].includes(kind) ? kind : "categories";
    let parsed;
    try { parsed = new URL(String(url || "")); } catch { throw new Error("Invalid JustPorn " + type + " URL."); }
    const rawHost = parsed.hostname.toLowerCase();
    const host = rawHost.startsWith("www.") ? rawHost.slice(4) : rawHost;
    const pathname = "/" + parsed.pathname.split("/").filter(Boolean).join("/") + "/";
    if (host !== "justporn.com" || !pathname.startsWith("/" + type + "/")) {
      throw new Error("Invalid JustPorn " + type + " URL. Open a JustPorn " + type + " page and send its full URL.");
    }
    // Canonicalize both www and non-www links before pagination.
    const base = "https://www.justporn.com" + pathname;
    const pageNo = Math.max(1, Number(page) || 1);
    const target = pageNo === 1 ? base : (base.endsWith("/") ? base.slice(0, -1) : base) + "/" + pageNo + "/";
    const response = await http.get(target);
    const html = String(response.data), $ = cheerio.load(html);
    const videos = parseCards(html, limit);
    const paging = paginationInfo($, target);
    const title = $("h1").first().text().trim() || $("title").first().text().trim() || "JustPorn collection";
    return { kind: type, title, url: base, page: pageNo, videos, nextUrl: paging.nextUrl,
      hasNext: !!paging.nextUrl || pageNo < paging.maxPage,
      sourceUrl: response.request?.res?.responseUrl || target };
  }

  async search(query, page = 1, limit = 10) {
    const clean = String(query || "").trim().replace(/\s+/g, " ");
    if (!clean) throw new Error("Enter a search term.");
    const slug = clean.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const pageNo = Math.max(1, Number(page) || 1);
    const path = pageNo > 1 ? `search/${encodeURIComponent(slug)}/${pageNo}/` : `search/${encodeURIComponent(slug)}/`;
    const response = await http.get(path);
    const html = String(response.data), videos = parseCards(html, limit);
    const totalMatch = html.match(/([\d,]+)\s+videos?\s+found/i) || html.match(/videos?\s*\(\s*([\d,]+)/i);
    return { query: clean, page: pageNo, total: totalMatch ? Number(totalMatch[1].replace(/,/g, "")) : null, videos, sourceUrl: response.request?.res?.responseUrl || absolute(path) };
  }

  async collectPage(pageUrl, page = 1, limit = 10) {
    const target = absolute(pageUrl);
    const pathname = new URL(target).pathname;
    const kind = pathname.startsWith("/models/") ? "models" : pathname.startsWith("/sites/") ? "sites" : "categories";
    const result = await this.getCollection(kind, target, page, limit);
    return { page, total: null, videos: result.videos, hasNext: result.hasNext, sourceUrl: result.sourceUrl };
  }

  async getVideo(video) {
    const target = video.url || absolute(`/video/${encodeURIComponent(video.id)}/`);
    const response = await http.get(target), html = String(response.data), $ = cheerio.load(html);
    const jsonLd = parseJsonLd(html), flash = extractFlashvars(html);
    // Some JustPorn media CDNs require the session cookies issued by the video page.
    const pageCookies = (response.headers["set-cookie"] || []).map(value => String(value).split(";")[0]).filter(Boolean).join("; ");
    const title = jsonLd.name || flash.video_title || $("title").first().text().trim() || video.title;
    const thumbnail = jsonLd.thumbnailUrl || flash.preview_url || $('meta[property="og:image"]').attr("content") || $('meta[name="twitter:image"]').attr("content") || $("video").attr("poster") || video.thumbnail;
    // JustPorn's real download menu uses signed get_file URLs with download=true.
    // JSON-LD contentUrl can resolve to a tiny player/preview response, so prefer
    // the explicit download anchors and retain their signed query string.
    const downloadQualities = $("a.download-link[href], a[href*=\"/get_file/\"]").toArray().map(anchor => {
      const link = $(anchor);
      const label = link.text().match(/\b\d{3,4}p\b/i)?.[0] || "MP4";
      const size = link.text().match(/[\d,.]+\s*(?:GB|GiB|MB|MiB)/i)?.[0] || "";
      const url = absolute(link.attr("href"));
      return { label, url, size, source: "download" };
    }).filter(item => item.url && /\/get_file\/\d+\//i.test(item.url));
    downloadQualities.sort((a, b) => (Number(b.label.match(/\d+/)?.[0]) || 0) - (Number(a.label.match(/\d+/)?.[0]) || 0));

    const playerQualities = [
      { label: flash.video_alt_url2_text || "1080p", url: flash.video_alt_url2, size: flash.video_alt_url2_size },
      { label: flash.video_alt_url_text || "720p", url: flash.video_alt_url, size: flash.video_alt_url_size },
      { label: flash.video_url_text || "480p", url: flash.video_url, size: flash.video_url_size }
    ].filter(item => item.url).map(item => ({ ...item, url: absolute(item.url), source: "player" }));
    // Keep the historically proven player-media URL first. JustPorn's explicit
    // get_file menu links remain available as fallbacks because some CDN sessions
    // return a tiny preview/placeholder response for those links.
    const preferredPlayer = playerQualities.find(item => /1080p/i.test(item.label))
      || playerQualities.find(item => /720p/i.test(item.label))
      || playerQualities.find(item => /480p/i.test(item.label))
      || playerQualities[0];
    const preferredDownload = downloadQualities.find(item => /1080p/i.test(item.label))
      || downloadQualities.find(item => /720p/i.test(item.label))
      || downloadQualities.find(item => /480p/i.test(item.label))
      || downloadQualities[0];
    const qualities = [...playerQualities, ...downloadQualities];
    const downloadCandidates = qualities.map(item => ({ ...item, url: item.url })).filter(item => item.url);
    const durationValue = jsonLd.duration || video.duration || "";
    return {
      ...video, id: String(flash.video_id || video.id), title,
      duration: displayDuration(durationValue), durationSeconds: durationSeconds(durationValue) || video.durationSeconds || 0,
      thumbnail: absolute(thumbnail), directUrl: preferredPlayer?.url || preferredDownload?.url || absolute(jsonLd.contentUrl),
      downloadCandidates, hlsUrl: "",
      // The signed MP4 is hosted by JustPorn's player; use its page as the HTTP Referer.
      referer: target, downloadStrategy: "aria2", downloadConnections: Math.max(1, Math.min(16, Number(process.env.JUSTPORN_DOWNLOAD_CONNECTIONS || process.env.DOWNLOAD_CONNECTIONS || 16))),
      httpHeaders: pageCookies ? { Cookie: pageCookies } : {},
      qualities, width: Number(flash.player_width) || undefined, height: Number(flash.player_height) || undefined,
      tags: String(flash.video_tags || "").split(",").map(x => x.trim()).filter(Boolean),
      models: String(flash.video_models || "").split(",").map(x => x.trim()).filter(Boolean),
      categories: String(flash.video_categories || "").split(",").map(x => x.trim()).filter(Boolean)
    };
  }
}

export const justPorn = new JustPornProvider();
