import axios from "axios";
import * as cheerio from "cheerio";

export const BASE_URL = "https://watchhentai.net";

const client = axios.create({
  baseURL: BASE_URL,
  timeout: 30000,
  maxRedirects: 5,
  headers: {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9"
  }
});

const absolute = (url) => {
  if (!url) return null;
  try { return new URL(url, BASE_URL).href; } catch { return null; }
};

const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();

function imageFrom($, root) {
  const img = $(root).find("img").first();
  return absolute(img.attr("data-src") || img.attr("data-lazy-src") || img.attr("data-original") || img.attr("src"));
}

function parseCard($, node, kind) {
  const el = $(node);
  const link = kind === "series"
    ? el.find(".data h3 a[href], .poster > a[href], h3 a[href]").first()
    : el.find(".data a[href], .poster a[href], a[href*='/videos/']").first();
  const href = absolute(link.attr("href") || el.find("a[href]").first().attr("href"));
  const title = clean(
    kind === "series"
      ? (link.attr("title") || link.text() || el.find(".data h3").text())
      : (link.attr("title") || [el.find(".serie").text(), el.find(".data h3").text()].filter(Boolean).join(" - "))
  );
  const id = (el.attr("id") || "").match(/post-(\\d+)/)?.[1] || el.attr("data-post-id") || null;
  const poster = imageFrom($, el.find(".poster").first().length ? el.find(".poster").first() : el);
  const text = clean(el.find(".data").text());
  return { id, title, url: href, poster, kind, date: clean(el.find(".date, .videotext").text()) || null, rawText: text || null };
}

function pagination($) {
  return {
    next: absolute($('link[rel="next"]').attr("href") || $(".pagination .next, a.next").attr("href")),
    previous: absolute($('link[rel="prev"]').attr("href") || $(".pagination .prev, a.prev").attr("href"))
  };
}

async function getHtml(url) {
  const response = await client.get(url);
  return { html: response.data, url: response.request?.res?.responseUrl || absolute(url), status: response.status };
}

export async function getHomepage() {
  const { html, url } = await getHtml("/");
  const $ = cheerio.load(html);
  const featured = $(".hero-tv-slide").map((_, el) => {
    const a = $(el).find(".hero-tv-title a, .hero-tv-button").first();
    return {
      id: $(el).attr("data-post-id") || null,
      title: clean(a.attr("title") || a.text()),
      url: absolute(a.attr("href")),
      poster: absolute($(el).find(".hero-tv-backdrop img").attr("data-src") || $(el).find(".hero-tv-backdrop img").attr("src")),
      rating: clean($(el).find(".hero-tv-rating").text()) || null,
      year: clean($(el).find(".hero-tv-year").text()) || null,
      genres: clean($(el).find(".hero-tv-genres").text()) || null
    };
  }).get().filter(x => x.url);
  const series = $("#dt-tvshows article.item.tvshows").map((_, el) => parseCard($, el, "series")).get();
  const episodes = $("article.item.se.episodes").map((_, el) => parseCard($, el, "episode")).get();
  return { source:"watchhentai", page:"home", url, title:clean($("title").text()), featured, series, episodes };
}

export async function getSeriesPage(page = 1) {
  const route = page > 1 ? `/series/page/${page}/` : "/series/";
  const { html, url } = await getHtml(route);
  const $ = cheerio.load(html);
  return {
    source:"watchhentai", page:"series", pageNumber:page, url,
    title:clean($("title").text()),
    items:$("#dt-tvshows article.item.tvshows, #archive-content article.item.tvshows").map((_, el) => parseCard($, el, "series")).get(),
    pagination:pagination($)
  };
}

export async function getEpisodesPage(page = 1) {
  const route = page > 1 ? `/videos/page/${page}/` : "/videos/";
  const { html, url } = await getHtml(route);
  const $ = cheerio.load(html);
  return {
    source:"watchhentai", page:"episodes", pageNumber:page, url,
    title:clean($("title").text()),
    items:$("article.item.se.episodes").map((_, el) => parseCard($, el, "episode")).get(),
    pagination:pagination($)
  };
}

export async function getSeriesDetails(input) {
  const { html, url } = await getHtml(input);
  const $ = cheerio.load(html);
  const title = clean($("h1").first().text() || $("meta[property='og:title']").attr("content"));
  const episodes = $("#episodes ul.episodios li a.tv-ep-card-link, #seasons ul.episodios li a").map((_, el) => {
    const a = $(el);
    return {
      title:clean(a.find(".eptitle").text() || a.attr("title") || a.text()),
      url:absolute(a.attr("href")),
      thumbnail:absolute(a.find("img").attr("data-src") || a.find("img").attr("src")),
      date:clean(a.find(".date").text()) || null
    };
  }).get().filter(x => x.url);
  return {
    source:"watchhentai", page:"series-detail", url, title,
    poster:absolute($(".poster img").first().attr("data-src") || $(".poster img").first().attr("src") || $("meta[property='og:image']").attr("content")),
    description:clean($(".wp-content, .desc, .description, .entry-content").first().text()) || clean($("meta[name='description']").attr("content")),
    rating:clean($(".dt_rating, .rating").first().text()) || null,
    genres:$("nav.genres a, .sgeneros a").map((_, el)=>clean($(el).text())).get(),
    episodes
  };
}

export async function getEpisodeDetails(input) {
  const { html, url } = await getHtml(input);
  const $ = cheerio.load(html);
  const downloadPage = absolute($(".ep-player-toolbar a[title='Download']").attr("href") || $(".ep-player-toolbar a[aria-label='Download']").attr("href"));
  const playerFrame = absolute($("#playeriframe").attr("src") || $(".dooplay_player iframe").attr("src") || $("iframe[src*='/player/']").attr("src"));
  const title = clean($(".ep-player-info h1").first().text() || $("h1").first().text());
  const seriesLink = absolute($(".ep-series-card__title a").attr("href") || $("#seasons a[href*='/series/']").attr("href"));
  const episodeNav = $(".ep-player-nav a");
  const previous = absolute(episodeNav.filter(".item-prev a").attr("href"));
  const next = absolute(episodeNav.filter(".item-next a").attr("href"));
  const schema = [];
  $("script[type='application/ld+json']").each((_, el) => {
    try {
      const data = JSON.parse($(el).text());
      if (data && (data["@type"] === "VideoObject" || Array.isArray(data))) schema.push(data);
    } catch {}
  });
  return {
    source:"watchhentai", page:"episode-detail", url, title,
    postId:$("body").attr("class")?.match(/postid-(\\d+)/)?.[1] || null,
    description:clean($("meta[name='description']").attr("content")),
    thumbnail:absolute($("meta[property='og:image']").attr("content")),
    date:clean($(".ep-player-info__date").text()) || null,
    views:clean($("#playernotice").text()) || null,
    duration:schema.find(x=>x["@type"]==="VideoObject")?.duration || null,
    series:{title:clean($(".ep-series-card__title").text()),url:seriesLink},
    playerFrame,
    downloadPage,
    navigation:{previous,next}
  };
}

export async function getDownloadDetails(input) {
  const { html, url } = await getHtml(input);
  const $ = cheerio.load(html);
  const gate = $(".dl-gate");
  const downloadUrl = absolute(gate.find("[data-download-url]").attr("data-download-url"));
  const title = clean($("#dl-card-title").text() || $("h1").first().text());
  return {
    source:"watchhentai", page:"download", url, title,
    postId:gate.attr("data-post-id") || null,
    thumbnail:absolute($(".dl-card__media img").attr("data-src") || $(".dl-card__media img").attr("src")),
    countdownSeconds:Number($("[data-dl-count]").text()) || null,
    downloadUrl,
    available:!!downloadUrl,
    note:downloadUrl ? "Direct download target extracted from the page HTML." : "Download target is not present in the initial HTML."
  };
}

// WatchHentai player pages obfuscate a URL with base64url + XOR + reverse + base64.
// Keep this helper isolated and covered by live tests before relying on player sources.
export function decodePlayerUrl(encoded) {
  if (!encoded) return null;
  try {
    let value = encoded.replace(/-/g, "+").replace(/_/g, "/");
    while (value.length % 4) value += "=";
    const first = Buffer.from(value, "base64");
    const xor = Buffer.alloc(first.length);
    for (let i = 0; i < first.length; i++) xor[i] = first[i] ^ ((13 + (i % 17)) & 255);
    const reversed = Buffer.from(xor.toString("latin1").split("").reverse().join(""), "latin1");
    return Buffer.from(reversed.toString("latin1"), "base64").toString("utf8");
  } catch {
    return null;
  }
}

export async function getPlayerDetails(input) {
  const { html, url } = await getHtml(input);
  const $ = cheerio.load(html);
  const title = clean($("title").text());
  const image = absolute($("meta[property='og:image']").attr("content") || $("meta[name='twitter:image']").attr("content"));
  const rawSources = [];
  const scripts = $("script").map((_, el) => $(el).html() || "").get().join("\\n");
  const re = /(?:whJwSources|whVjsSources)\\s*=\\s*(\\[[\\s\\S]*?\\]);/g;
  let match;
  while ((match = re.exec(scripts))) {
    try {
      const rows = JSON.parse(match[1]);
      for (const row of rows) rawSources.push({ label:row.label || null, type:row.type || null, encoded:row.file });
    } catch {}
  }
  const sources = rawSources.map(row => ({...row,url:decodePlayerUrl(row.encoded)})).filter(row=>row.url);
  const jsonLd = $("script[type='application/ld+json']").map((_,el)=>$(el).text()).get();
  return {source:"watchhentai",page:"player",url,title,thumbnail:image,sources};
}

export async function search(query, page = 1) {
  const params = new URLSearchParams({ s:query });
  const route = page > 1 ? `/?${params.toString()}&paged=${page}` : `/?${params.toString()}`;
  const { html, url } = await getHtml(route);
  const $ = cheerio.load(html);
  const series = $("#dt-tvshows article.item.tvshows, article.item.tvshows").map((_,el)=>parseCard($,el,"series")).get();
  const episodes = $("article.item.se.episodes").map((_,el)=>parseCard($,el,"episode")).get();
  return {source:"watchhentai",page:"search",query,pageNumber:page,url,items:[...series,...episodes],pagination:pagination($)};
}
