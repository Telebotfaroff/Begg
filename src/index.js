import "dotenv/config";
import { Bot, InlineKeyboard, InputFile } from "grammy";
import { run } from "@grammyjs/runner";
import * as cheerio from "cheerio";
import PQueue from "p-queue";
import { mkdirSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { xfeed } from "./providers/xfeed.js";
import { justPorn } from "./providers/justporn.js";
import { watchPorn } from "./providers/watchporn.js";
import { downloadVideo } from "./services/downloader.js";
import { WzgramUploader } from "./services/wzgram.js";
import { uploadFileNext } from "./services/filenext.js";
import { collectSearchResults, collectPageResults } from "./services/collection-engine.js";
import { PostgresStore } from "./services/postgres-store.js";
import { buildVideoCaption, escapeHtml, formatBytes, formatDuration, progressMessage, videoCaption } from "./utils/format.js";

for (const key of ["BOT_TOKEN", "API_ID", "API_HASH"]) {
  if (!process.env[key]) throw new Error("Missing environment variable: " + key);
}

const bot = new Bot(process.env.BOT_TOKEN);
const uploader = new WzgramUploader();
const store = new PostgresStore();
let databaseReady = false;
bot.use(async (ctx, next) => {
  if (databaseReady && ctx.from) {
    await store.upsertUser(ctx.from).catch(error => console.warn("[BEGG] User profile persistence failed:", error.message));
  }
  await next();
});
const clampWorkers = (value, fallback, max) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(1, Math.min(max, Math.floor(parsed))) : fallback;
};
let downloadConcurrency = clampWorkers(process.env.DOWNLOAD_WORKERS, 3, 5);
let fileNextUploadConcurrency = clampWorkers(process.env.FILENEXT_UPLOAD_WORKERS, 2, 3);
const downloadQueue = new PQueue({ concurrency: downloadConcurrency });
const uploadQueue = new PQueue({ concurrency: 3 });
const telegramUploadQueue = new PQueue({ concurrency: 1 });
const fileNextUploadQueue = new PQueue({ concurrency: fileNextUploadConcurrency });
const sessions = new Map();
const activeDownloads = new Map();
const selectedSources = new Map();
const selectedDestinations = new Map();
const channelConfigs = new Map();
const OWNER_ID = "7367490186";
const pendingChannelSetup = new Map();
const pendingAccessAction = new Map();
const pendingBatchSize = new Map();
let botUserId = null;
const validDestinations = new Set(["telegram", "filenext", "both"]);
const configuredDestination = String(process.env.DEFAULT_UPLOAD_DESTINATION || "telegram").toLowerCase();
const defaultDestination = validDestinations.has(configuredDestination) ? configuredDestination : "telegram";
async function destinationFor(userId) {
  const key = String(userId);
  if (selectedDestinations.has(key)) return selectedDestinations.get(key);
  let destination = defaultDestination;
  if (databaseReady) {
    const saved = await store.getUserSettings(key);
    if (validDestinations.has(saved.default_destination)) destination = saved.default_destination;
  }
  selectedDestinations.set(key, destination);
  return destination;
}
function destinationLabel(value) { return value === "filenext" ? "FileNext" : value === "both" ? "Both" : "Telegram"; }
function destinationSettingsKeyboard(current) {
  return new InlineKeyboard()
    .text((current === "telegram" ? "✓ " : "") + "📨 Telegram", "prefdest:telegram").row()
    .text((current === "filenext" ? "✓ " : "") + "☁️ FileNext", "prefdest:filenext").row()
    .text((current === "both" ? "✓ " : "") + "🔁 Both", "prefdest:both").row()
    .text("⬅️ Main menu", "menu:home");
}
function homeKeyboard(owner = false) {
  const keyboard = new InlineKeyboard()
    .text("🔎 Search videos", "menu:search").text("🔗 Paste website URL", "menu:url").row()
    .text("⚙️ Settings", "menu:settings").text("📡 Upload channels", "menu:channels");
  if (owner) keyboard.row().text("🛡 Manage users", "menu:access");
  return keyboard;
}
function sourceKeyboard() {
  return new InlineKeyboard()
    .text("Xfeed", "source:xfeed").text("JustPorn", "source:justporn").row()
    .text("WatchPorn", "source:watchporn").row()
    .text("⬅️ Main menu", "menu:home");
}
function settingsKeyboard(owner = false) {
  const keyboard = new InlineKeyboard();
  if (owner) keyboard.text("⚙️ Worker settings", "settings:workers").row();
  return keyboard
    .text("📤 Default upload destination", "settings:destination").row()
    .text("📡 Upload channels", "menu:channels").row()
    .text("⬅️ Main menu", "menu:home");
}
function workerSettingsKeyboard() {
  return new InlineKeyboard()
    .text("➖", "workers:download:-1").text("📥 Download " + downloadConcurrency, "workers:noop").text("➕", "workers:download:1").row()
    .text("➖", "workers:filenext:-1").text("☁️ FileNext " + fileNextUploadConcurrency, "workers:noop").text("➕", "workers:filenext:1").row()
    .text("📨 Telegram upload: 1 (fixed)", "workers:noop").row()
    .text("⬅️ Settings", "menu:settings");
}
function workerSettingsText() {
  return "⚙️ <b>WORKER SETTINGS</b>\n\n📥 Download workers: <b>" + downloadConcurrency + "/5</b>\n☁️ FileNext upload workers: <b>" + fileNextUploadConcurrency + "/3</b>\n📨 Telegram upload workers: <b>1/1 (fixed)</b>\n\nChanges apply immediately. Telegram uploads remain limited to one at a time.";
}
function accessKeyboard(users = []) {
  const keyboard = new InlineKeyboard()
    .text("➕ Allow user", "access:add").text("➖ Refresh users", "access:remove").row();
  for (const id of users.filter(id => id !== OWNER_ID).slice(0, 8)) keyboard.text("❌ " + id, "access:revoke:" + id).row();
  return keyboard.text("⬅️ Main menu", "menu:home");
}
async function editOrReplyText(ctx, text, options = {}) {
  const message = ctx.callbackQuery?.message;
  if (!message) return ctx.reply(text, options);
  if (typeof message.text === "string") {
    return ctx.api.editMessageText(ctx.chat.id, message.message_id, text, options);
  }
  // Telegram cannot edit a photo/video/sticker as text. Replace it with a text menu.
  try {
    await ctx.api.deleteMessage(ctx.chat.id, message.message_id);
  } catch {}
  return ctx.reply(text, options);
}
async function showHome(ctx, edit = false) {
  const text = "🎬 <b>BEGG CONTROL CENTER</b>\n\nWhat would you like to do?\n\n📤 Default destination: <b>" + destinationLabel(await destinationFor(ctx.from.id)) + "</b>\n🌐 Sources: <b>Xfeed · JustPorn · WatchPorn</b>\n⚡ Downloads and uploads are managed automatically.";
  const options = { parse_mode: "HTML", reply_markup: homeKeyboard(isOwner(ctx)) };
  if (edit && ctx.callbackQuery?.message) return editOrReplyText(ctx, text, options);
  return ctx.reply(text, options);
}
async function showAccessPanel(ctx, edit = false) {
  if (!isOwner(ctx)) return ctx.reply("Owner only.");
  const users = [...allowedUsers].sort();
  const text = "🛡 <b>USER ACCESS CONTROL</b>\n\n👑 Owner: <code>" + OWNER_ID + "</code>\n👥 Allowed users: <b>" + users.length + "</b>\n\n" + users.map(id => "• <code>" + id + "</code>" + (id === OWNER_ID ? " — owner" : "")).join("\n") + "\n\nTap a user below to revoke access, or add a user.";
  const options = { parse_mode: "HTML", reply_markup: accessKeyboard(users) };
  if (edit && ctx.callbackQuery?.message) return editOrReplyText(ctx, text, options);
  return ctx.reply(text, options);
}
const pendingSearch = new Set();
const modelPageQueues = new Map();
const modelPageQueueRunning = new Set();

function isQueueableCollectionUrl(value) {
  try {
    const url = new URL(value);
    const source = providers.find(item => item.hosts.includes(url.hostname.toLowerCase()));
    if (!source) return false;
    const isModel = ["justporn", "watchporn"].includes(source.key) &&
      /^\/models\/[^/]+\/?$/i.test(url.pathname);
    const isJustPornSite = source.key === "justporn" &&
      /^\/sites\/[^/]+\/?$/i.test(url.pathname);
    return isModel || isJustPornSite;
  } catch {
    return false;
  }
}

function extractUrls(text) {
  return [...String(text || "").matchAll(/https?:\/\/[^\s<>]+/gi)]
    .map(match => match[0].replace(/[),.!?]+$/, ""));
}

async function drainModelPageQueue(ctx) {
  const chatId = ctx.chat.id;
  if (modelPageQueueRunning.has(chatId)) return;
  modelPageQueueRunning.add(chatId);
  const queue = modelPageQueues.get(chatId) || [];
  try {
    while (queue.length) {
      const url = queue.shift();
      modelPageQueues.set(chatId, queue);
      await ctx.reply(
        "🚀 <b>BEGG · NEXT COLLECTION STARTING</b>\n\n🔗 " + escapeHtml(url) +
        "\n\n⏳ Other collection pages will remain queued until this batch finishes.",
        { parse_mode: "HTML", disable_web_page_preview: true }
      ).catch(() => {});
      await runSearch(ctx, url);
    }
  } finally {
    modelPageQueueRunning.delete(chatId);
    if (!queue.length) modelPageQueues.delete(chatId);
    else void drainModelPageQueue(ctx);
  }
}

async function enqueueModelPages(ctx, urls) {
  const chatId = ctx.chat.id;
  const queue = modelPageQueues.get(chatId) || [];
  const seen = new Set(queue);
  const accepted = [];
  for (const url of urls) {
    if (!seen.has(url)) {
      queue.push(url);
      seen.add(url);
      accepted.push(url);
    }
  }
  modelPageQueues.set(chatId, queue);
  await ctx.reply(
    "📚 <b>BEGG · COLLECTION URL QUEUE</b>\n\n➕ Added: <b>" + accepted.length +
    "</b>\n⏳ Waiting: <b>" + queue.length + "</b>\n\n" +
    (modelPageQueueRunning.has(chatId)
      ? "▶️ The current model batch will finish first."
      : "▶️ Starting the first model page now.") +
    "\n\nOnly one collection page is processed at a time.",
    { parse_mode: "HTML", disable_web_page_preview: true }
  );
  if (!modelPageQueueRunning.has(chatId)) void drainModelPageQueue(ctx);
}
const providers = [
  { key: "xfeed", hosts: ["xfeed.com", "www.xfeed.com"], provider: xfeed },
  { key: "justporn", hosts: ["justporn.com", "www.justporn.com"], provider: justPorn },
  { key: "watchporn", hosts: ["watchporn.to", "www.watchporn.to"], provider: watchPorn }
];
function providerForUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Enter a valid URL."); }
  const found = providers.find(item => item.hosts.includes(url.hostname.toLowerCase()));
  if (!found) throw new Error("Unsupported website. Supported: Xfeed, JustPorn and WatchPorn.");
  return found;
}
const storage = process.env.DOWNLOAD_DIR || "/content/begg-storage";
const resultLimit = Math.max(1, Math.min(10, Number(process.env.SEARCH_RESULT_LIMIT || 10)));
const allowedUsers = new Set([OWNER_ID, ...(process.env.ALLOWED_USERS || "").split(",").map(v => v.trim()).filter(Boolean)]);
const isOwner = ctx => String(ctx.from?.id || "") === OWNER_ID;
const isAllowed = ctx => allowedUsers.has(String(ctx.from?.id || ""));
mkdirSync(storage, { recursive: true });
const sourceKeys = ["watchporn", "justporn", "xfeed"];
const sourceTitle = key => key === "watchporn" ? "WatchPorn" : key === "justporn" ? "JustPorn" : "Xfeed";
async function getChannelConfig(userId, sourceKey = "xfeed") {
  if (!sourceKeys.includes(sourceKey)) sourceKey = "xfeed";
  const cacheKey = String(userId) + ":" + sourceKey;
  if (channelConfigs.has(cacheKey)) return channelConfigs.get(cacheKey);
  const config = { telegram: process.env.TELEGRAM_UPLOAD_CHANNEL_ID || "", filenext: process.env.FILENEXT_LINK_CHANNEL_ID || "" };
  if (databaseReady) {
    const saved = await store.getUserSettings(String(userId));
    const tk = "telegram_upload_channel_" + sourceKey, fk = "filenext_link_channel_" + sourceKey;
    if (Object.hasOwn(saved, tk)) config.telegram = saved[tk];
    else if (sourceKey === "xfeed" && Object.hasOwn(saved, "telegram_upload_channel")) config.telegram = saved.telegram_upload_channel;
    if (Object.hasOwn(saved, fk)) config.filenext = saved[fk];
    else if (sourceKey === "xfeed" && Object.hasOwn(saved, "filenext_link_channel")) config.filenext = saved.filenext_link_channel;
  }
  channelConfigs.set(cacheKey, config);
  return config;
}
async function saveChannelConfig(userId, sourceKey, kind, value) {
  if (!sourceKeys.includes(sourceKey)) throw new Error("Unknown website.");
  const config = await getChannelConfig(userId, sourceKey);
  config[kind] = String(value || "");
  channelConfigs.set(String(userId) + ":" + sourceKey, config);
  if (databaseReady) await store.setUserSetting(userId, (kind === "telegram" ? "telegram_upload_channel_" : "filenext_link_channel_") + sourceKey, config[kind]);
  return config;
}
function channelLabel(value) { return value ? escapeHtml(String(value)) : "Not configured (falls back to private chat)"; }
function channelsKeyboard() {
  const keyboard = new InlineKeyboard();
  for (const source of sourceKeys) {
    keyboard.text("⚙️ " + sourceTitle(source), "channel:noop").row()
      .text("🎬 Set video", "channel:set:" + source + ":telegram").text("🔗 Set FileNext", "channel:set:" + source + ":filenext").row()
      .text("♻️ Clear video", "channel:clear:" + source + ":telegram").text("♻️ Clear FileNext", "channel:clear:" + source + ":filenext").row();
  }
  return keyboard.text("⬅️ Main menu", "menu:home");
}
async function channelPanel(userId) {
  const configs = {};
  for (const source of sourceKeys) configs[source] = await getChannelConfig(userId, source);
  return {
    text: "🗂 <b>BEGG · WEBSITE UPLOAD CHANNELS</b>\n\n" + sourceKeys.map(source =>
      "🌐 <b>" + sourceTitle(source) + "</b>\n🎬 Video: " + channelLabel(configs[source].telegram) +
      "\n🔗 FileNext: " + channelLabel(configs[source].filenext)).join("\n\n") +
      "\n\n" + (databaseReady ? "💾 Settings persist in PostgreSQL." : "⚠️ Settings last for this runtime only without PostgreSQL.") +
      "\n\nAdd BEGG as administrator in each configured channel.",
    keyboard: channelsKeyboard()
  };
}
const makeBar = (index, count, mode) => {
  const keyboard = new InlineKeyboard();
  if (count > 1) keyboard.text("⬅️ Previous", "page:prev").text((index + 1) + "/" + count, "page:noop").text("Next ➡️", "page:next").row();
  keyboard.text("⬇️ Download", "download:" + index);
  if (mode !== "video" && count > 1) keyboard.text("⬇️ Download 3", "batch:run:3");
  if (mode !== "video") keyboard.row().text("📥 Download All", "batch:menu");
  keyboard.row().text("🏠 Menu", "menu:home");
  return keyboard;
};

function isTelegramPhotoUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !!url.hostname;
  } catch {
    return false;
  }
}

async function fetchThumbnail(video) {
  const url = video?.thumbnail;
  if (!isTelegramPhotoUrl(url)) return null;
  try {
    const response = await fetch(url, {
      headers: {
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
        ...(video.url ? { referer: video.url } : {})
      },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const contentType = (response.headers.get("content-type") || "").split(";")[0].toLowerCase();
    const declaredSize = Number(response.headers.get("content-length") || 0);
    if (declaredSize > 8 * 1024 * 1024) throw new Error("Thumbnail exceeds 8 MB");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > 8 * 1024 * 1024) throw new Error("Thumbnail is empty or too large");
    const isPng = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isWebp = buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
    const isGif = buffer.toString("ascii", 0, 3) === "GIF";
    if (!contentType.startsWith("image/") && !isPng && !isJpeg && !isWebp && !isGif) {
      throw new Error("Thumbnail URL did not return an image");
    }
    const extension = isPng ? "png" : isWebp ? "webp" : isGif ? "gif" : "jpg";
    return { buffer, filename: "begg-thumbnail." + extension };
  } catch (error) {
    console.warn("[BEGG] Website thumbnail fetch failed:", error.message);
    return null;
  }
}

async function resolveFileNextPostMetadata(details = {}, result = {}) {
  const metadata = { ...details };
  const sourceUrl = String(details.url || details.sourceUrl || "");
  if (sourceUrl && /^https?:\/\//i.test(sourceUrl)) {
    try {
      const response = await fetch(sourceUrl, {
        headers: {
          "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
          "accept": "text/html,application/xhtml+xml"
        },
        redirect: "follow",
        signal: AbortSignal.timeout(12000)
      });
      if (response.ok) {
        const html = await response.text();
        const $ = cheerio.load(html);
        metadata.title ||= $('meta[property="og:title"]').attr("content") ||
          $('meta[name="twitter:title"]').attr("content") || $("h1").first().text().trim() ||
          $("title").first().text().trim();
        metadata.pageThumbnail = $('meta[property="og:image"]').attr("content") ||
          $('meta[name="twitter:image"]').attr("content") || $("video").attr("poster") || "";
        if (metadata.pageThumbnail) {
          try { metadata.pageThumbnail = new URL(metadata.pageThumbnail, response.url || sourceUrl).href; } catch {}
        }
      }
    } catch (error) {
      console.warn("[BEGG] FileNext post metadata lookup failed:", error.message);
    }
  }
  metadata.title = String(metadata.title || result.name || result.filename || "BEGG video").trim().slice(0, 180);
  metadata.thumbnail = String(metadata.thumbnail || "");
  return metadata;
}

async function postFileNextLink(target, details = {}, result = {}) {
  const url = String(result.share_url || result.url || "");
  if (!url) throw new Error("FileNext did not return a share URL.");
  const metadata = await resolveFileNextPostMetadata(details, result);
  const modelSlug = String(details.modelSlug || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const caption = "☁️ <b><a href=\"https://t.me/lokidevx\">DEVX</a> · FILENEXT VIDEO</b>\n\n🎬 <b>" +
    escapeHtml(metadata.title) + "</b>" +
    (metadata.duration ? "\n⏱ " + escapeHtml(String(metadata.duration)) : "") +
    (modelSlug ? "\n#" + escapeHtml(modelSlug) : "") +
    '\n\n🔗 ' + escapeHtml(url);
  let thumb = await fetchThumbnail(metadata);
  if (!thumb && metadata.pageThumbnail && metadata.pageThumbnail !== metadata.thumbnail) {
    thumb = await fetchThumbnail({ ...metadata, thumbnail: metadata.pageThumbnail });
  }
  if (thumb) {
    try {
      await bot.api.sendPhoto(target, new InputFile(thumb.buffer, thumb.filename), {
        caption, parse_mode: "HTML"
      });
      return { postedAs: "photo", title: metadata.title, thumbnail: true };
    } catch (error) {
      console.warn("[BEGG] FileNext channel photo post failed; using link preview:", error.message);
    }
  }
  // Keep the title in the message even when the source image is unavailable.
  // Telegram can then generate a rich preview from the FileNext share page.
  await bot.api.sendMessage(target, caption, {
    parse_mode: "HTML",
    link_preview_options: { is_disabled: false, prefer_large_media: true }
  });
  return { postedAs: "link", title: metadata.title, thumbnail: false };
}

async function showResult(chatId, messageId, index) {
  const state = sessions.get(chatId);
  if (!state?.videos.length) return;
  const nextIndex = Math.max(0, Math.min(index, state.videos.length - 1));
  state.index = nextIndex;
  const video = state.videos[nextIndex];
  const caption = videoCaption(video, nextIndex, state.total);
  const reply_markup = makeBar(nextIndex, state.videos.length, state.mode);
  const thumb = await fetchThumbnail(video);

  if (messageId && thumb) {
    try {
      await bot.api.editMessageMedia(chatId, messageId,
        { type: "photo", media: new InputFile(thumb.buffer, thumb.filename), caption, parse_mode: "HTML" },
        { reply_markup });
      return;
    } catch (error) {
      console.warn("[BEGG] Website thumbnail edit failed; replacing result message:", error.message);
    }
  } else if (messageId) {
    console.warn("[BEGG] No usable website thumbnail; replacing previous result card with text.");
  }

  if (messageId) await bot.api.deleteMessage(chatId, messageId).catch(() => {});
  if (thumb) {
    try {
      await bot.api.sendPhoto(chatId, new InputFile(thumb.buffer, thumb.filename), { caption, parse_mode: "HTML", reply_markup });
      return;
    } catch (error) {
      console.warn("[BEGG] Website thumbnail send failed; showing text card:", error.message);
    }
  }
  await bot.api.sendMessage(chatId, caption, { parse_mode: "HTML", reply_markup });
}


function formatDeliverySuccess(item) {
  const destination = escapeHtml(item.destination);
  const target = item.chatFallback
    ? " → <b>private chat fallback</b>"
    : item.target ? " → <code>" + escapeHtml(String(item.target)) + "</code>" : "";
  const result = item.url ? '<a href="' + escapeHtml(item.url) + '">Open FileNext link</a>' : "video uploaded";
  const warning = item.postError ? " · link-channel post failed: " + escapeHtml(String(item.postError.message).slice(0, 160)) : "";
  return destination + target + ": " + result + warning;
}

async function deliverFile({ destination, chatId, file, details, channels, onStatus }) {
  const jobs = [];
  if (destination === "telegram" || destination === "both") {
    jobs.push((async () => {
      await onStatus?.("Starting Telegram upload");
      const configuredTarget = String(channels?.telegram || "").trim();
      const chatFallback = !configuredTarget;
      const target = configuredTarget || chatId;
      if (chatFallback) console.info("[BEGG] No " + (details.sourceKey || "website") + " video channel configured; uploading to requesting chat.");
      await telegramUploadQueue.add(() => uploader.upload({
        chatId: target, path: file.path, caption: buildVideoCaption(details, file),
        duration: details.durationSeconds || Math.round(file.metadata?.duration || 0),
        width: details.width || file.metadata?.width,
        height: details.height || file.metadata?.height,
        thumbnail: details.thumbnail,
        onProgress: (current, total) => onStatus?.("Telegram channel", current, total || file.size)
      }));
      return { destination: "Telegram", target, chatFallback, url: null };
    })());
  }
  if (destination === "filenext" || destination === "both") {
    jobs.push((async () => {
      await onStatus?.("Starting FileNext upload");
      const result = await fileNextUploadQueue.add(() => uploadFileNext(file.path, {
        name: file.filename,
        onProgress: (current, total) => onStatus?.("FileNext", current, total || file.size)
      }));
      const configuredTarget = String(channels?.filenext || "").trim();
      const chatFallback = !configuredTarget;
      const target = configuredTarget || chatId;
      if (chatFallback) console.info("[BEGG] No " + (details.sourceKey || "website") + " FileNext channel configured; posting share card to requesting chat.");
      let postError = null;
      try {
        await postFileNextLink(target, details, result);
      } catch (error) {
        postError = error;
        console.warn("[BEGG] FileNext uploaded but link-channel posting failed:", error.message);
      }
      return { destination: "FileNext", url: result.share_url, fileId: result.file_id, target, chatFallback, postError };
    })());
  }
  const settled = await Promise.allSettled(jobs);
  const successes = settled.filter(item => item.status === "fulfilled").map(item => item.value);
  const failures = settled.filter(item => item.status === "rejected").map(item => item.reason);
  if (!successes.length) throw new AggregateError(failures, failures.map(error => error.message).join(" | ") || "All upload destinations failed.");
  return { successes, failures };
}

async function runSearch(ctx, query) {
  const isPageUrl = /^https?:\/\//i.test(query);
  const explicitSearch = !isPageUrl ? String(query).match(/^(xfeed|justporn|watchporn)\s*:\s*(.+)$/i) : null;
  const searchQuery = explicitSearch ? explicitSearch[2].trim() : query;
  const selectedKey = explicitSearch ? explicitSearch[1].toLowerCase() : (selectedSources.get(ctx.chat.id) || "xfeed");
  let selected;
  try {
    selected = isPageUrl
      ? providerForUrl(query)
      : providers.find(item => item.key === selectedKey);
    if (!selected) throw new Error("Unknown website provider.");
  } catch (error) { return ctx.reply("❌ " + error.message); }
  const videoPageUrl = isPageUrl && /\/video\//i.test(new URL(query).pathname);
  const status = await ctx.reply(videoPageUrl ? "🎬 Inspecting video page…" : "🔎 Searching " + selected.key + "…");
  try {
    let result;
    if (videoPageUrl) {
      const parsedUrl = new URL(query);
      const id = parsedUrl.pathname.match(/\/video\/([^\/]+)/i)?.[1] || query;
      const details = await selected.provider.getVideo({ id, url: query, title: "Video" });
      const relatedTerm = [
        ...(details.models || []), ...(details.categories || []), ...(details.tags || []),
        details.uploader, details.studio, details.title
      ].map(value => String(value || "").trim()).find(Boolean) || details.title;
      let relatedVideos = [];
      if (relatedTerm) {
        try {
          const related = await selected.provider.search(relatedTerm, 1, resultLimit);
          relatedVideos = (related.videos || []).filter(item => item.url !== details.url && item.id !== details.id);
        } catch (relatedError) {
          console.warn("[BEGG] Related-content lookup failed:", relatedError.message);
        }
      }
      details.relatedCount = relatedVideos.length;
      result = { query: relatedTerm || details.title, videos: [details, ...relatedVideos], total: relatedVideos.length + 1, sourceUrl: query };
    } else if (isPageUrl && (
      (["justporn", "watchporn"].includes(selected.key) && /^\/models\/[^\/]+\/?$/i.test(new URL(query).pathname)) ||
      (selected.key === "justporn" && /^\/sites\/[^\/]+\/?$/i.test(new URL(query).pathname))
    )) {
      const collectionType = new URL(query).pathname.startsWith("/sites/") ? "site" : "model";
      result = await collectPageResults(selected.provider, query, {
        maxItems: 5000,
        pageSize: 50,
        maxPages: 200,
        onPage: async info => {
          await ctx.api.editMessageText(ctx.chat.id, status.message_id,
            "🔎 <b>BEGG · " + collectionType.toUpperCase() + " COLLECTION</b>\n\n🏷 <b>" + escapeHtml(new URL(query).pathname.split("/").filter(Boolean).at(-1).replace(/-/g, " ")) +
            "</b>\n📄 Pages scanned: <b>" + info.page + "</b>\n🎞 Videos collected: <b>" + info.collected + "</b>",
            { parse_mode: "HTML" }).catch(() => {});
        }
      });
      result.query = new URL(query).pathname.split("/").filter(Boolean).at(-1).replace(/-/g, " ");
      result.sourceUrl = query;
    } else {
      result = isPageUrl
        ? await selected.provider.collectPage(query, 1, resultLimit)
        : await selected.provider.search(searchQuery, 1, resultLimit);
    }
    if (!result.videos?.length) {
      await ctx.api.editMessageText(ctx.chat.id, status.message_id, "No results found. Try another keyword or page URL.");
      return;
    }
    const isCollectionUrl = isPageUrl && (
      (["justporn", "watchporn"].includes(selected.key) && /^\/models\/[^\/]+\/?$/i.test(new URL(query).pathname)) ||
      (selected.key === "justporn" && /^\/sites\/[^\/]+\/?$/i.test(new URL(query).pathname))
    );
    const collectionMode = isCollectionUrl
      ? (new URL(query).pathname.startsWith("/sites/") ? "site-collection" : "model-collection")
      : null;
    sessions.set(ctx.chat.id, {
      query: result.query || searchQuery,
      mode: videoPageUrl ? "video" : collectionMode || (isPageUrl ? "page" : "search"),
      pageUrl: isPageUrl && !videoPageUrl ? query : null, videos: result.videos,
      pagesScanned: result.pagesScanned || 1,
      total: result.reportedTotal || result.total || result.videos.length, sourceUrl: result.sourceUrl || query, index: 0,
      modelSlug: isPageUrl && selected.key === "justporn" && /^\/models\/[^/]+\/?$/i.test(new URL(query).pathname)
        ? new URL(query).pathname.split("/").filter(Boolean).at(-1).toLowerCase() : "",
      provider: selected.provider, sourceKey: selected.key
    });
    if (collectionMode === "model-collection") {
      const discovered = result.videos.length;
      const reported = Number(result.reportedTotal || result.total || 0);
      const totalLine = reported > 0 && reported !== discovered
        ? "\n📚 Website total: <b>" + reported + "</b>"
        : "";
      const cappedLine = discovered >= 5000
        ? "\n⚠️ Scan safety limit reached (5,000 posts)."
        : "";
      await ctx.api.editMessageText(ctx.chat.id, status.message_id,
        "✅ <b>BEGG · MODEL COLLECTION FOUND</b>\n\n🏷 <b>" +
        escapeHtml(result.query) + "</b>\n🎞 Unique posts found: <b>" + discovered +
        "</b>" + totalLine + cappedLine +
        "\n\n🚀 Starting automatic download of all discovered posts…",
        { parse_mode: "HTML" }).catch(() => {});
      await runBatch(ctx, discovered);
      return;
    }
    await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
    await showResult(ctx.chat.id, null, 0);
  } catch (error) {
    console.error("Search failed:", error);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, "❌ Search failed: " + error.message.slice(0, 250));
  }
}

async function startDownload(ctx, index, destination = null) {
  const chatId = ctx.chat.id;
  destination = destination || await destinationFor(ctx.from.id);
  const session = sessions.get(chatId);
  const video = session?.videos[index];
  if (!video) return ctx.answerCallbackQuery({ text: "This result expired. Search again.", show_alert: true });
  await ctx.answerCallbackQuery({ text: "Download queued" });
  const title = escapeHtml(String(video.title).slice(0, 180));
  const sourceKey = session.sourceKey || "xfeed";
  const provider = session.provider;
  const channels = await getChannelConfig(ctx.from.id, sourceKey);
  const cancelId = randomUUID();
  const controller = new AbortController();
  const cancelKeyboard = new InlineKeyboard().text("✖️ Cancel download", "cancel:" + cancelId);
  const status = await ctx.reply(
    "🟡 <b>BEGG · TASK QUEUED</b>\n\n📄 <b>" + title + "</b>\n\n⏳ Waiting for the download worker…",
    { parse_mode: "HTML", reply_markup: cancelKeyboard }
  );

  activeDownloads.set(cancelId, { controller, ownerId: String(ctx.from.id), chatId, statusMessageId: status.message_id, persistentJobId: null });
  const persistentJobId = databaseReady ? await store.createIndividualJob({
    ownerTelegramId: ctx.from.id, chatId, statusMessageId: status.message_id,
    sourceKey, video, destination
  }) : null;
  if (persistentJobId) await store.updateJobRecord(persistentJobId, { status: "queued" });
  activeDownloads.get(cancelId).persistentJobId = persistentJobId;

  const downloadTask = downloadQueue.add(async () => {
    if (persistentJobId) await store.updateJobRecord(persistentJobId, { status: "downloading", downloadStartedAt: Date.now() });
    const startedAt = Date.now();
    await ctx.api.editMessageText(chatId, status.message_id,
      "🔎 <b>BEGG · PREPARING DOWNLOAD</b>\n\n📄 <b>" + title + "</b>\n\n🌐 Resolving source and checking media streams…",
      { parse_mode: "HTML", reply_markup: cancelKeyboard });
    const details = await provider.getVideo(video);
    details.sourceKey = sourceKey;
    details.modelSlug = session.modelSlug || "";
    if (persistentJobId) await store.updateJobRecord(persistentJobId, {
      metadata: { resolvedDetails: details },
      downloadEngine: details.downloadStrategy || "yt-dlp / HTTP fallback"
    });
    let lastUpdate = 0;
    const file = await downloadVideo(details, storage, async progress => {
      const now = Date.now();
      if (now - lastUpdate < 4000) return;
      lastUpdate = now;
      const message = progressMessage({
        phase: "download",
        filename: String(details.title || video.title).slice(0, 100) + ".mp4",
        current: progress.current,
        total: progress.total,
        totalEstimated: !!progress.totalEstimated,
        speed: progress.speed || 0,
        eta: progress.eta,
        elapsed: (now - startedAt) / 1000,
        status: progress.status || "Downloading to Colab",
        detail: "Source: " + (sessions.get(chatId)?.sourceKey || "selected provider") + " · Download engine: " + (details.downloadStrategy || "yt-dlp / HTTP fallback")
      });
      await ctx.api.editMessageText(chatId, status.message_id, message, { parse_mode: "HTML", reply_markup: cancelKeyboard }).catch(error => {
        console.warn("[BEGG] Download progress notification update failed:", error.message);
      });
    }, controller.signal);

    await ctx.api.editMessageReplyMarkup(chatId, status.message_id, { reply_markup: undefined }).catch(() => {});
    const downloadFinishedAt = Date.now();
    if (persistentJobId) await store.updateJobRecord(persistentJobId, {
      status: "downloaded", file, downloadFinishedAt,
      metadata: { downloadSeconds: (downloadFinishedAt - startedAt) / 1000 }
    });
    await ctx.api.editMessageText(chatId, status.message_id,
      "✅ <b>DOWNLOAD COMPLETE</b>\n\n📄 <b>" + escapeHtml(file.filename) +
      "</b>\n📦 <b>Verified size:</b> " + formatBytes(file.size) +
      "\n⏱ <b>Download time:</b> " + formatDuration((downloadFinishedAt - startedAt) / 1000) +
      "\n\n📤 Destination: <b>" + destination.toUpperCase() + "</b>\n\n⏳ Waiting for upload worker…",
      { parse_mode: "HTML" }).catch(() => {});
    return { details, file, startedAt, downloadFinishedAt };
  }, { signal: controller.signal });

  downloadTask.then(async ({ details, file, startedAt, downloadFinishedAt }) => {
    try {
      await uploadQueue.add(async () => {
        const uploadStarted = Date.now();
        // One shared Telegram message for every upload destination. Each uploader
        // updates its own row; a serialized, globally throttled renderer prevents
        // Telegram and FileNext progress callbacks from overwriting one another.
        const uploadProgressByTarget = new Map();
        let lastNotificationEdit = 0;
        let notificationEditChain = Promise.resolve();
        const renderCombinedUpload = async (force = false) => {
          const now = Date.now();
          if (!force && now - lastNotificationEdit < 4000) return;
          lastNotificationEdit = now;
          const sections = [...uploadProgressByTarget.entries()].map(([target, state]) => {
            const heading = target === "FileNext" ? "☁️ <b>FileNext</b>" : "📨 <b>Telegram</b>";
            if (typeof state.current !== "number" || !state.total) {
              return heading + "\n⏳ " + escapeHtml(state.status || "Preparing upload…");
            }
            const ratio = Math.max(0, Math.min(1, state.current / state.total));
            const percent = Math.round(ratio * 100);
            const filled = Math.round(ratio * 10);
            const bar = "▰".repeat(filled) + "▱".repeat(10 - filled);
            const speed = state.speed > 0 ? " · ⚡ " + formatBytes(state.speed) + "/s" : "";
            const eta = Number.isFinite(state.eta) ? " · ETA " + formatDuration(state.eta) : "";
            return heading + "\n" + bar + " <b>" + percent + "%</b>" +
              "\n📦 " + formatBytes(state.current) + " / " + formatBytes(state.total) + speed + eta;
          });
          const message = "⬆️ <b>BEGG · UPLOAD CENTER</b>\n\n📄 <b>" + escapeHtml(file.filename) +
            "</b>\n\n" + sections.join("\n\n") +
            "\n\n⚙️ Uploads are running independently.";
          notificationEditChain = notificationEditChain.then(() =>
            ctx.api.editMessageText(chatId, status.message_id, message, { parse_mode: "HTML" })
              .catch(error => console.warn("[BEGG] Combined upload notification update failed:", error.message))
          );
          await notificationEditChain;
        };
        const delivery = await deliverFile({
          destination, chatId, file, details, channels,
          onStatus: async (target, current, total) => {
            const now = Date.now();
            const previous = uploadProgressByTarget.get(target) || { lastBytes: 0, lastAt: uploadStarted };
            const hasProgress = typeof current === "number" && typeof total === "number" && total > 0;
            const elapsed = Math.max(0.25, (now - previous.lastAt) / 1000);
            const speed = hasProgress ? Math.max(0, current - previous.lastBytes) / elapsed : 0;
            uploadProgressByTarget.set(target, {
              current: hasProgress ? current : previous.current,
              total: hasProgress ? total : previous.total,
              speed: speed || previous.speed || 0,
              eta: speed > 0 ? Math.max(0, total - current) / speed : previous.eta,
              status: hasProgress ? "Uploading" : String(current || "Preparing upload…"),
              lastBytes: hasProgress ? current : previous.lastBytes,
              lastAt: hasProgress ? now : previous.lastAt
            });
            await renderCombinedUpload(!hasProgress);
          }
        });
        const uploadFinishedAt = Date.now();
        if (persistentJobId) await store.updateJobRecord(persistentJobId, {
          status: delivery.failures.length ? "failed" : "completed",
          file, destination, uploadStartedAt: uploadStarted, uploadFinishedAt,
          delivery: {
            successes: delivery.successes.map(item => ({ destination: item.destination, target: item.target, url: item.url, chatFallback: item.chatFallback })),
            failures: delivery.failures.map(error => String(error.message || error))
          },
          error: delivery.failures.map(error => error.message).join(" | ") || null,
          metadata: { uploadSeconds: (uploadFinishedAt - uploadStarted) / 1000 }
        });
        if (!delivery.failures.length) unlinkSync(file.path);
        const deliveredText = delivery.successes.map(formatDeliverySuccess).join("\n");
        const failedText = delivery.failures.length ? "\n\n⚠️ Failed: " + delivery.failures.map(error => escapeHtml(error.message.slice(0, 220))).join("\n") : "";
        await ctx.api.editMessageText(chatId, status.message_id,
          "🎉 <b>BEGG · DELIVERY FINISHED</b>\n\n📄 <b>File:</b> " + escapeHtml(file.filename) +
          "\n📦 <b>Verified size:</b> " + formatBytes(file.size) +
          "\n⬇️ <b>Download:</b> " + formatDuration((downloadFinishedAt - startedAt) / 1000) +
          "\n⬆️ <b>Upload time:</b> " + formatDuration((uploadFinishedAt - uploadStarted) / 1000) +
          "\n⏱ <b>Total task time:</b> " + formatDuration((uploadFinishedAt - startedAt) / 1000) +
          "\n\n" + deliveredText + failedText +
          (delivery.failures.length ? "\n\n💾 File retained: <code>" + escapeHtml(file.path) + "</code>" : "\n\n🧹 Temporary file removed"),
          { parse_mode: "HTML" });
      });
    } catch (error) {
      if (persistentJobId) await store.updateJobRecord(persistentJobId, { status: "failed", error: error.message, metadata: { stage: "upload" } }).catch(() => {});
      console.error("Upload failed:", error);
      await ctx.api.editMessageText(chatId, status.message_id,
        "❌ <b>BEGG · UPLOAD FAILED</b>\n\n📄 <b>File:</b> " + escapeHtml(file.filename) +
        "\n📦 <b>Verified size:</b> " + formatBytes(file.size) +
        "\n💾 <b>File retained:</b> <code>" + escapeHtml(file.path) + "</code>" +
        "\n\n<code>" + escapeHtml(String(error.message).slice(0, 500)) + "</code>",
        { parse_mode: "HTML" }).catch(() => {});
    }
  }).catch(async error => {
    const cancelled = controller.signal.aborted || error.name === "AbortError" || /cancelled by user/i.test(error.message);
    if (persistentJobId) await store.updateJobRecord(persistentJobId, { status: cancelled ? "cancelled" : "failed", error: cancelled ? "Cancelled by user" : error.message, metadata: { stage: "download" } }).catch(() => {});
    console.error("Download failed:", error);
    await ctx.api.editMessageText(chatId, status.message_id, cancelled
      ? "🛑 <b>BEGG · DOWNLOAD CANCELLED</b>\n\n📄 <b>" + title + "</b>\n\nTemporary download stopped and partial files removed."
      : "❌ <b>BEGG · DOWNLOAD FAILED</b>\n\n📄 <b>" + title + "</b>\n\n<code>" + escapeHtml(String(error.message).slice(0, 500)) + "</code>",
      { parse_mode: "HTML" }).catch(() => {});
  }).finally(() => { activeDownloads.delete(cancelId); });
}


async function safeBatchReply(ctx, text, options = {}) {
  try {
    return await ctx.reply(text, options);
  } catch (error) {
    console.warn("[BEGG] Batch notification send failed; continuing without per-video status message:", error.message);
    return null;
  }
}

async function safeBatchEdit(chatId, messageId, text, options = {}) {
  if (!messageId) return;
  try {
    return await bot.api.editMessageText(chatId, messageId, text, options);
  } catch (error) {
    console.warn("[BEGG] Batch notification edit failed; continuing:", error.message);
  }
}

async function runBatch(ctx, maxItems, destination = null) {
  const chatId = ctx.chat.id;
  destination = destination || await destinationFor(ctx.from.id);
  const state = sessions.get(chatId);
  if (!state?.query) return ctx.reply("Search again before starting a batch.");
  const channels = await getChannelConfig(ctx.from.id, state.sourceKey);
  const status = await ctx.reply("🔎 <b>BEGG · COLLECTING RESULTS</b>\n\nScanning website pages and removing duplicate results…", { parse_mode: "HTML" });
  let batchId = null;
  let lastScanStatusEdit = 0;
  try {
    const collectOptions = {
      maxItems,
      pageSize: 10,
      onPage: async info => {
        const scanNow = Date.now();
        if (scanNow - lastScanStatusEdit < 4000) return;
        lastScanStatusEdit = scanNow;
        await ctx.api.editMessageText(chatId, status.message_id,
          "🔎 <b>BEGG · SCANNING RESULTS</b>\n\n📄 Pages scanned: <b>" + info.page +
          "</b>\n🎞 Videos collected: <b>" + info.collected + "</b>" +
          (info.reportedTotal ? "\n📚 Website reports: <b>" + info.reportedTotal + "</b>" : ""),
          { parse_mode: "HTML" }).catch(() => {});
      }
    };
    const collection = state.mode === "model-collection"
      ? { videos: state.videos.slice(0, maxItems), pagesScanned: state.pagesScanned || 1, reportedTotal: state.videos.length }
      : state.mode === "page"
        ? await collectPageResults(state.provider, state.pageUrl, collectOptions)
        : await collectSearchResults(state.provider, state.query, collectOptions);
    if (!collection.videos.length) {
      await ctx.api.editMessageText(chatId, status.message_id, "No videos were found in the selected result pages.");
      return;
    }
    let selectedVideos = collection.videos;
    let skippedDuplicates = 0;
    if (databaseReady) {
      selectedVideos = await store.filterNotCompleted(state.sourceKey, selectedVideos);
      skippedDuplicates = collection.videos.length - selectedVideos.length;
    }
    if (!selectedVideos.length) {
      await ctx.api.editMessageText(chatId, status.message_id,
        "ℹ️ All " + collection.videos.length + " discovered videos were already uploaded. No new downloads queued.");
      return;
    }
    state.videos = selectedVideos;
    state.total = collection.reportedTotal || selectedVideos.length;
    if (databaseReady) {
      batchId = await store.createBatch({
        ownerTelegramId: ctx.from.id,
        sourceKey: state.sourceKey,
        sourceUrl: state.sourceUrl || state.pageUrl || "https://xfeed.com/",
        queryText: state.query,
        mode: "manual",
        chatId,
        destination,
        pagesScanned: collection.pagesScanned,
        reportedTotal: collection.reportedTotal,
        skippedDuplicates,
        metadata: { collectionQuery: state.query, collectionMode: state.mode, sourcePageUrl: state.pageUrl },
        videos: selectedVideos
      });
      await store.updateBatch(batchId, "running");
    }
    let completed = 0, failed = 0, nextIndex = 0;
    const activeBatchItems = new Map();
    let lastBatchStatusEdit = 0;
    let batchStatusEditQueue = Promise.resolve();
    const refreshBatchStatus = (force = false) => {
      const now = Date.now();
      if (!force && now - lastBatchStatusEdit < 4000) return batchStatusEditQueue;
      lastBatchStatusEdit = now;

      const items = [...activeBatchItems.values()];
      const downloading = items.filter(item =>
        ["Preparing", "Resolving source", "Downloading"].includes(item.stage)
      ).length;
      const uploading = items.filter(item =>
        Object.values(item.uploadTargets || {}).includes("Uploading")
      ).length;
      const waitingUpload = items.filter(item => item.stage === "Waiting for upload").length;
      const fileNextActive = items.filter(item => item.uploadTargets?.FileNext === "Uploading").length;
      const telegramActive = items.filter(item => item.uploadTargets?.Telegram === "Uploading").length;
      const queued = Math.max(0, selectedVideos.length - completed - failed - downloading - uploading - waitingUpload);

      const activeText = items.slice(0, 5).map(item => {
        const targets = Object.entries(item.uploadTargets || {})
          .filter(([, state]) => state === "Uploading" || state === "Preparing")
          .map(([name, state]) => (state === "Uploading" ? "Uploading " : "Preparing ") + name);
        const stage = targets.length ? targets.join(" + ") : item.stage;
        const transfer = [];
        if (item.speed > 0) transfer.push(formatBytes(item.speed) + "/s");
        if (item.currentBytes > 0 && item.totalBytes > 0) {
          transfer.push(Math.min(100, Math.floor(item.currentBytes / item.totalBytes * 100)) + "%");
        }
        const transferText = transfer.length ? " · <b>" + transfer.join(" · ") + "</b>" : "";
        return "• <b>#" + item.index + "</b> " + escapeHtml(item.title) + " — " + escapeHtml(stage) + transferText;
      });

      const lines = [
        "⚙️ <b>BEGG · BATCH CONTROL</b>",
        "━━━━━━━━━━━━━━━━━━━━",
        "",
        "🎞 Total: <b>" + selectedVideos.length + "</b>",
        "✅ Completed: <b>" + completed + "</b>",
        "❌ Failed: <b>" + failed + "</b>",
        "📥 Downloading: <b>" + downloading + "/" + downloadConcurrency + "</b>",
        "☁️ Uploading: <b>" + uploading + "</b>",
        "⏳ Waiting for upload: <b>" + waitingUpload + "</b>",
        "📋 Queued: <b>" + queued + "</b>",
        "",
        "━━━━━━━━━━━━━━━━━━━━",
        "⚙️ Download workers: <b>" + downloading + "/" + downloadConcurrency + "</b>",
        "☁️ FileNext workers: <b>" + fileNextActive + "/" + fileNextUploadConcurrency + "</b>",
        "📨 Telegram workers: <b>" + telegramActive + "/1</b>"
      ];
      if (activeText.length) lines.push("", "<b>ACTIVE TASKS</b>", ...activeText);
      const message = lines.join("\n");

      batchStatusEditQueue = batchStatusEditQueue
        .then(() => ctx.api.editMessageText(chatId, status.message_id, message, { parse_mode: "HTML" }))
        .catch(error => console.warn("[BEGG] Batch status update failed:", error.message));
      return batchStatusEditQueue;
    };
    const batchWorkers = Array.from({ length: Math.min(downloadConcurrency, selectedVideos.length) }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= selectedVideos.length) return;
        const video = selectedVideos[index];
        const rawTitle = String(video.title || "Untitled video").slice(0, 120);
        const title = escapeHtml(rawTitle);
        activeBatchItems.set(video.id, { index: index + 1, title: rawTitle, stage: "Preparing" });
        await refreshBatchStatus();
        const itemStatus = null;
        let file = null;
        try {
          if (batchId) await store.updateJob(batchId, state.sourceKey, video.id, "downloading", null, { stage: "download", startedAt: new Date().toISOString(), destination, requestedVideo: video });
          await safeBatchEdit(chatId, itemStatus?.message_id,
            "🔎 <b>BEGG · PREPARING DOWNLOAD</b>\n\n🎞 Video <b>" + (index + 1) + "/" + selectedVideos.length +
            "</b>\n📄 <b>" + title + "</b>\n\nResolving source and checking media streams…",
            { parse_mode: "HTML" }).catch(() => {});
          activeBatchItems.set(video.id, { index: index + 1, title: rawTitle, stage: "Resolving source" });
          await refreshBatchStatus();
          const details = await state.provider.getVideo(video);
          details.sourceKey = state.sourceKey;
          details.modelSlug = state.modelSlug || "";
          if (batchId) await store.updateJob(batchId, state.sourceKey, video.id, "downloading", null, { resolvedDetails: details, downloadEngine: details.downloadStrategy || "yt-dlp / HTTP fallback" });
          let lastDownloadUpdate = 0;
          const downloadStarted = Date.now();
          file = await downloadVideo(details, storage, async progress => {
            const now = Date.now();
            if (now - lastDownloadUpdate < 4000) return;
            lastDownloadUpdate = now;
            activeBatchItems.set(video.id, {
              ...(activeBatchItems.get(video.id) || {}),
              index: index + 1, title: rawTitle, stage: "Downloading",
              speed: Number(progress.speed) || 0,
              currentBytes: Number(progress.current) || 0,
              totalBytes: Number(progress.total) || 0
            });
            await refreshBatchStatus();
            await safeBatchEdit(chatId, itemStatus?.message_id, progressMessage({
              phase: "download", filename: String(details.title || video.title).slice(0, 100),
              current: progress.current, total: progress.total, totalEstimated: !!progress.totalEstimated,
              speed: progress.speed || 0, eta: progress.eta,
              elapsed: (now - downloadStarted) / 1000,
              status: "Downloading video " + (index + 1) + "/" + selectedVideos.length,
              detail: "Source: " + state.sourceKey + " · Up to 3 concurrent downloads"
            }), { parse_mode: "HTML" }).catch(() => {});
          });
          if (batchId) await store.updateJob(batchId, state.sourceKey, video.id, "uploading", null, { file: { filename: file.filename, path: file.path, size: file.size, metadata: file.metadata }, downloadedAt: new Date().toISOString() });
          activeBatchItems.set(video.id, { index: index + 1, title: rawTitle, stage: "Waiting for upload", uploadTargets: {} });
          await refreshBatchStatus();
          const uploadStarted = Date.now();
          const uploadProgressByTarget = new Map();
          await safeBatchEdit(chatId, itemStatus?.message_id,
            "✅ <b>DOWNLOAD COMPLETE</b>\n\n📄 <b>" + escapeHtml(file.filename) +
            "</b>\n📦 " + formatBytes(file.size) + "\n\n⏳ Waiting for an upload slot…",
            { parse_mode: "HTML" }).catch(() => {});
          const delivery = await uploadQueue.add(() => deliverFile({
            destination, chatId, file, details, channels,
            onStatus: async (target, current, total) => {
              const now = Date.now();
              const progressState = uploadProgressByTarget.get(target) || { lastUpdate: 0, lastBytes: 0, lastAt: uploadStarted };
              if (typeof current === "number" && now - progressState.lastUpdate < 3500 && current < total) return;
              const speed = typeof current === "number"
                ? Math.max(0, current - progressState.lastBytes) / Math.max(0.25, (now - progressState.lastAt) / 1000) : 0;
              const batchItem = activeBatchItems.get(video.id) || { index: index + 1, title: rawTitle, stage: "Uploading", uploadTargets: {} };
              batchItem.uploadTargets ||= {};
              const targetKey = /filenext/i.test(String(target)) ? "FileNext" : "Telegram";
              if (typeof current === "number") {
                batchItem.uploadTargets[targetKey] = "Uploading";
                batchItem.speed = speed;
                batchItem.currentBytes = current;
                batchItem.totalBytes = Number(total) || 0;
              }
              else if (/starting/i.test(String(target))) batchItem.uploadTargets[targetKey] = "Preparing";
              batchItem.stage = "Uploading";
              activeBatchItems.set(video.id, batchItem);
              await refreshBatchStatus();
              const message = typeof current === "number" ? progressMessage({
                phase: "upload", filename: file.filename, current, total,
                speed, eta: speed > 0 ? Math.max(0, total - current) / speed : null,
                elapsed: (now - uploadStarted) / 1000,
                status: "Video " + (index + 1) + "/" + selectedVideos.length + " · " + target,
                detail: target === "FileNext" ? "Resumable upload · parallel parts" : "Telegram MTProto · streamable video"
              }) : "⬆️ <b>BEGG · " + escapeHtml(String(target).toUpperCase()) + "</b>\n\n" + escapeHtml(file.filename) + "\n\n⏳ Preparing upload…";
              await safeBatchEdit(chatId, itemStatus?.message_id, message, { parse_mode: "HTML" }).catch(error => {
                console.warn("[BEGG] Batch upload notification update failed:", error.message);
              });
              if (typeof current === "number") {
                progressState.lastBytes = current;
                progressState.lastAt = now;
              }
              progressState.lastUpdate = now;
              uploadProgressByTarget.set(target, progressState);
            }
          }));
          activeBatchItems.delete(video.id);
          if (!delivery.failures.length) unlinkSync(file.path);
          if (delivery.failures.length) failed++;
          else completed++;
          if (batchId) await store.updateJob(batchId, state.sourceKey, video.id, delivery.failures.length ? "failed" : "completed",
            delivery.failures.map(error => error.message).join(" | "),
            { file: { filename: file.filename, path: file.path, size: file.size, metadata: file.metadata },
              destination, delivery: { successes: delivery.successes.map(item => ({ destination: item.destination, target: item.target, url: item.url, chatFallback: item.chatFallback })),
                failures: delivery.failures.map(error => error.message) }, finishedAt: new Date().toISOString() });
          const deliveredText = delivery.successes.map(formatDeliverySuccess).join("\n");
          const failedText = delivery.failures.length
            ? "\n\n⚠️ Upload issue: " + escapeHtml(delivery.failures.map(error => error.message).join(" | ").slice(0, 350)) +
              "\n💾 File retained: <code>" + escapeHtml(file.path) + "</code>"
            : "\n\n🧹 Temporary file removed";
          await safeBatchEdit(chatId, itemStatus?.message_id,
            (delivery.failures.length ? "⚠️" : "🎉") + " <b>BEGG · VIDEO " + (delivery.failures.length ? "PARTIAL" : "COMPLETE") +
            "</b>\n\n🎞 Video <b>" + (index + 1) + "/" + selectedVideos.length + "</b>\n📄 <b>" +
            escapeHtml(file.filename) + "</b>\n📦 " + formatBytes(file.size) +
            "\n\n" + deliveredText + failedText,
            { parse_mode: "HTML" }).catch(() => {});
        } catch (error) {
          failed++;
          if (file?.path) {
            // Keep a partially delivered file for retry; failed downloads are cleaned by the downloader.
            console.warn("[BEGG] Retaining batch file after failure:", file.path);
          }
          if (batchId) await store.updateJob(batchId, state.sourceKey, video.id, "failed", error.message).catch(() => {});
          activeBatchItems.delete(video.id);
          console.error("[BEGG] Batch item failed:", video.id, error);
          await safeBatchEdit(chatId, itemStatus?.message_id,
            "❌ <b>BEGG · VIDEO FAILED</b>\n\n🎞 Video <b>" + (index + 1) + "/" + selectedVideos.length +
            "</b>\n📄 <b>" + title + "</b>\n\n<code>" + escapeHtml(String(error.message).slice(0, 350)) +
            "</code>", { parse_mode: "HTML" }).catch(() => {});
        }
        await refreshBatchStatus();
      }
    });
    await Promise.all(batchWorkers);
    await refreshBatchStatus(true);
    if (batchId) await store.updateBatch(batchId, "completed");
    await ctx.api.editMessageText(chatId, status.message_id,
      "🎉 <b>BEGG · BATCH FINISHED</b>\n\n📚 Discovered: <b>" + collection.videos.length +
      "</b>\n⏭ Skipped duplicates: <b>" + skippedDuplicates + "</b>\n📥 Selected: <b>" + selectedVideos.length +
      "</b>\n✅ Uploaded: <b>" + completed + "</b>\n❌ Failed: <b>" + failed +
      "</b>\n📄 Pages scanned: <b>" + collection.pagesScanned + "</b>" +
      (databaseReady ? "\n💾 Batch saved in PostgreSQL." : "\n⚠️ PostgreSQL is not configured; batch history is not persistent."),
      { parse_mode: "HTML" });
  } catch (error) {
    if (batchId) await store.updateBatch(batchId, "failed").catch(() => {});
    console.error("[BEGG] Batch failed:", error);
    await ctx.api.editMessageText(chatId, status.message_id,
      "❌ <b>BEGG · BATCH FAILED</b>\n\n<code>" + escapeHtml(String(error.message).slice(0, 500)) + "</code>",
      { parse_mode: "HTML" }).catch(() => {});
  }
}

bot.command("start", async ctx => {
  if (!isAllowed(ctx)) return ctx.reply("Access denied.");
  await showHome(ctx);
});
bot.command("search", async ctx => {
  if (!isAllowed(ctx)) return;
  const query = ctx.match?.trim();
  if (!query) {
    pendingSearch.add(ctx.chat.id);
    return ctx.reply("🌐 <b>Choose a search website</b>\n\nSelect the source, then send your search keyword.", {
      parse_mode: "HTML", reply_markup: sourceKeyboard()
    });
  }
  await runSearch(ctx, query);
});
bot.command("destination", async ctx => {
  if (!isAllowed(ctx)) return;
  const current = await destinationFor(ctx.from.id);
  await ctx.reply("📤 <b>Default upload destination</b>\n\nCurrent: <b>" + destinationLabel(current) + "</b>\n\nChoose once. BEGG will reuse this destination automatically for individual downloads and batches.", { parse_mode: "HTML", reply_markup: destinationSettingsKeyboard(current) });
});
async function verifyWritableChannel(input) {
  if (!botUserId) throw new Error("Bot identity is not ready yet. Try again in a moment.");
  const chat = await bot.api.getChat(input);
  if (chat.type !== "channel") throw new Error("That is not a Telegram channel. Send its numeric channel ID or @username.");
  const member = await bot.api.getChatMember(chat.id, botUserId);
  if (member.status !== "administrator" && member.status !== "creator") {
    throw new Error("Make BEGG an administrator of that channel first, then try again.");
  }
  if (member.status === "administrator" && member.can_post_messages === false) {
    throw new Error("BEGG is an administrator but does not have permission to post messages in that channel.");
  }
  return String(chat.id);
}
bot.command("channels", async ctx => {
  if (!isAllowed(ctx)) return;
  const panel = await channelPanel(ctx.from.id);
  await ctx.reply(panel.text, { parse_mode: "HTML", reply_markup: panel.keyboard });
});
bot.command("settings", async ctx => {
  if (!isAllowed(ctx)) return;
  const current = await destinationFor(ctx.from.id);
  await ctx.reply("⚙️ <b>BEGG Settings</b>\n\n📤 Upload destination: <b>" + destinationLabel(current) + "</b>", { parse_mode: "HTML", reply_markup: settingsKeyboard(isOwner(ctx)) });
});
bot.command("source", async ctx => {
  if (!isAllowed(ctx)) return;
  pendingSearch.add(ctx.chat.id);
  await ctx.reply("🌐 <b>Select your default search source</b>", {
    parse_mode: "HTML", reply_markup: sourceKeyboard()
  });
});
bot.callbackQuery(/^channel:set:(watchporn|justporn|xfeed):(telegram|filenext)$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  const [, , sourceKey, kind] = ctx.callbackQuery.data.split(":");
  pendingChannelSetup.set(String(ctx.from.id), { sourceKey, kind });
  await ctx.answerCallbackQuery();
  await ctx.reply(kind === "telegram"
    ? "🎬 Send the channel ID or @username for " + sourceTitle(sourceKey) + " video uploads. Add BEGG as administrator first. Send /cancel to stop."
    : "🔗 Send the channel ID or @username for " + sourceTitle(sourceKey) + " FileNext thumbnail/title/link posts. Add BEGG as administrator first. Send /cancel to stop.");
});
bot.callbackQuery(/^channel:clear:(watchporn|justporn|xfeed):(telegram|filenext)$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  const [, , sourceKey, kind] = ctx.callbackQuery.data.split(":");
  await saveChannelConfig(ctx.from.id, sourceKey, kind, "");
  await ctx.answerCallbackQuery({ text: sourceTitle(sourceKey) + " channel cleared." });
  const panel = await channelPanel(ctx.from.id);
  await editOrReplyText(ctx, panel.text, { parse_mode: "HTML", reply_markup: panel.keyboard });
});
bot.callbackQuery(/^channel:noop$/, ctx => ctx.answerCallbackQuery());
bot.callbackQuery(/^settings:workers$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCallbackQuery({ text: "Owner only." });
  await ctx.answerCallbackQuery();
  await editOrReplyText(ctx, workerSettingsText(), { parse_mode: "HTML", reply_markup: workerSettingsKeyboard() });
});
bot.callbackQuery(/^workers:noop$/, ctx => ctx.answerCallbackQuery({ text: "Telegram upload concurrency is fixed at 1." }));
bot.callbackQuery(/^workers:(download|filenext):(-1|1)$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCallbackQuery({ text: "Owner only." });
  const [, kind, direction] = ctx.callbackQuery.data.split(":");
  const delta = Number(direction);
  if (kind === "download") {
    downloadConcurrency = clampWorkers(downloadConcurrency + delta, downloadConcurrency, 5);
    downloadQueue.concurrency = downloadConcurrency;
  } else {
    fileNextUploadConcurrency = clampWorkers(fileNextUploadConcurrency + delta, fileNextUploadConcurrency, 3);
    fileNextUploadQueue.concurrency = fileNextUploadConcurrency;
  }
  if (databaseReady) {
    await store.setUserSetting(OWNER_ID, "download_workers", downloadConcurrency);
    await store.setUserSetting(OWNER_ID, "filenext_upload_workers", fileNextUploadConcurrency);
  }
  await ctx.answerCallbackQuery({ text: "Worker limits updated." });
  await editOrReplyText(ctx, workerSettingsText(), { parse_mode: "HTML", reply_markup: workerSettingsKeyboard() });
});
bot.callbackQuery(/^settings:destination$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  await ctx.answerCallbackQuery();
  const current = await destinationFor(ctx.from.id);
  await editOrReplyText(ctx,
    "📤 <b>Default upload destination</b>\n\nCurrent: <b>" + destinationLabel(current) + "</b>\n\nChoose your preferred destination:",
    { parse_mode: "HTML", reply_markup: destinationSettingsKeyboard(current) });
});
bot.callbackQuery(/^prefdest:(telegram|filenext|both)$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  const destination = ctx.callbackQuery.data.split(":")[1];
  selectedDestinations.set(String(ctx.from.id), destination);
  if (databaseReady) await store.setUserSetting(ctx.from.id, "default_destination", destination);
  await ctx.answerCallbackQuery({ text: "Default set to " + destinationLabel(destination) });
  await editOrReplyText(ctx,
    "✅ <b>Upload destination updated</b>\n\nDefault destination: <b>" + destinationLabel(destination) + "</b>\n\nNew downloads and batches will use this destination unless you choose another.",
    { parse_mode: "HTML", reply_markup: destinationSettingsKeyboard(destination) });
});
bot.callbackQuery(/^menu:home$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  await ctx.answerCallbackQuery();
  await showHome(ctx, true);
});
bot.callbackQuery(/^menu:search$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  await ctx.answerCallbackQuery();
  await editOrReplyText(ctx,
    "🌐 <b>Choose a website</b>\n\nSelect a source, then send a keyword or listing URL.",
    { parse_mode: "HTML", reply_markup: sourceKeyboard() });
});
bot.callbackQuery(/^menu:url$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  await ctx.answerCallbackQuery();
  await ctx.reply("🔗 <b>Send a website URL</b>\n\nPaste an Xfeed, JustPorn or WatchPorn video, category, performer, model or listing URL.", { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("⬅️ Main menu", "menu:home") });
});
bot.callbackQuery(/^menu:settings$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  await ctx.answerCallbackQuery();
  const current = await destinationFor(ctx.from.id);
  await editOrReplyText(ctx,
    "⚙️ <b>BEGG SETTINGS</b>\n\n📤 Default upload destination: <b>" + destinationLabel(current) + "</b>\n📥 Download workers: <b>" + downloadConcurrency + "</b>\n☁️ FileNext workers: <b>" + fileNextUploadConcurrency + "</b>\n📨 Telegram workers: <b>1 (fixed)</b>\n📡 Manage output channels and delivery preferences.",
    { parse_mode: "HTML", reply_markup: settingsKeyboard(isOwner(ctx)) });
});
bot.callbackQuery(/^menu:channels$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  await ctx.answerCallbackQuery();
  const panel = await channelPanel(ctx.from.id);
  await editOrReplyText(ctx, panel.text, { parse_mode: "HTML", reply_markup: panel.keyboard });
});
bot.callbackQuery(/^menu:access$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCallbackQuery({ text: "Owner only." });
  await ctx.answerCallbackQuery();
  await showAccessPanel(ctx, true);
});
bot.callbackQuery(/^access:add$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCallbackQuery({ text: "Owner only." });
  pendingAccessAction.set(String(ctx.from.id), "allow");
  await ctx.answerCallbackQuery();
  await ctx.reply("➕ <b>Allow a user</b>\n\nSend their numeric Telegram user ID. Send /cancel to stop.", { parse_mode: "HTML" });
});
bot.callbackQuery(/^access:remove$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCallbackQuery({ text: "Owner only." });
  await ctx.answerCallbackQuery();
  await showAccessPanel(ctx, true);
});
bot.callbackQuery(/^access:revoke:(\d{5,20})$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCallbackQuery({ text: "Owner only." });
  const userId = ctx.callbackQuery.data.split(":")[2];
  if (userId === OWNER_ID) return ctx.answerCallbackQuery({ text: "Owner access is permanent.", show_alert: true });
  allowedUsers.delete(userId);
  if (databaseReady) await store.setAllowedUser(userId, false, OWNER_ID);
  await ctx.answerCallbackQuery({ text: "Access revoked." });
  await showAccessPanel(ctx, true);
});
bot.command("allow", async ctx => {
  if (!isOwner(ctx)) return ctx.reply("Owner only.");
  const userId = String(ctx.match || "").trim();
  if (!/^\d{5,20}$/.test(userId)) return ctx.reply("Usage: /allow TELEGRAM_USER_ID");
  if (userId === OWNER_ID) return ctx.reply("Owner access is permanent.");
  allowedUsers.add(userId);
  if (databaseReady) await store.setAllowedUser(userId, true, OWNER_ID);
  await ctx.reply("✅ User <code>" + userId + "</code> is now allowed." + (databaseReady ? "\n💾 Access saved in PostgreSQL." : "\n⚠️ Without PostgreSQL, this grant lasts only for this runtime."));
});
bot.command("deny", async ctx => {
  if (!isOwner(ctx)) return ctx.reply("Owner only.");
  const userId = String(ctx.match || "").trim();
  if (!/^\d{5,20}$/.test(userId)) return ctx.reply("Usage: /deny TELEGRAM_USER_ID");
  if (userId === OWNER_ID) return ctx.reply("The owner cannot be removed.");
  allowedUsers.delete(userId);
  if (databaseReady) await store.setAllowedUser(userId, false, OWNER_ID);
  await ctx.reply("⛔ User <code>" + userId + "</code> has been denied." + (databaseReady ? "\n💾 Access change saved in PostgreSQL." : "\n⚠️ Without PostgreSQL, this change lasts only for this runtime."));
});
bot.command("users", async ctx => {
  if (!isOwner(ctx)) return ctx.reply("Owner only.");
  const users = [...allowedUsers].sort();
  await ctx.reply("👥 <b>BEGG allowed users</b>\n\n" + users.map(id => "• <code>" + id + "</code>" + (id === OWNER_ID ? " — owner" : "")).join("\n") + "\n\n" + (databaseReady ? "Access list is persisted in PostgreSQL." : "Access list is in memory; configure DATABASE_URL for persistence."), { parse_mode: "HTML" });
});
bot.command("help", async ctx => {
  if (!isAllowed(ctx)) return;
  await ctx.reply("Use the buttons in the BEGG Control Center to search, browse, configure delivery and manage access. You can also send a supported website URL or search keyword directly.\n\n/start — open the control center");
});
bot.on("message:text", async ctx => {
  if (!isAllowed(ctx)) return;
  const pendingBatch = pendingBatchSize.get(ctx.chat.id);
  if (pendingBatch && pendingBatch.userId === String(ctx.from.id)) {
    const value = ctx.message.text.trim();
    if (value === "/cancel") {
      pendingBatchSize.delete(ctx.chat.id);
      return ctx.reply("Custom batch cancelled.");
    }
    const count = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < 1 || count > pendingBatch.max) {
      return ctx.reply("Send a whole number between 1 and " + pendingBatch.max + ", or /cancel.");
    }
    pendingBatchSize.delete(ctx.chat.id);
    return runBatch(ctx, count);
  }
  const pendingAccess = pendingAccessAction.get(String(ctx.from.id));
  if (pendingAccess) {
    if (ctx.message.text.trim() === "/cancel") {
      pendingAccessAction.delete(String(ctx.from.id));
      return ctx.reply("Cancelled.", { reply_markup: homeKeyboard(true) });
    }
    const userId = ctx.message.text.trim();
    if (!/^\d{5,20}$/.test(userId)) return ctx.reply("Send a numeric Telegram user ID, or /cancel.");
    if (userId === OWNER_ID) return ctx.reply("Owner access is permanent. Send another ID or /cancel.");
    pendingAccessAction.delete(String(ctx.from.id));
    allowedUsers.add(userId);
    if (databaseReady) await store.setAllowedUser(userId, true, OWNER_ID);
    await ctx.reply("✅ Access granted to <code>" + userId + "</code>" +
      (databaseReady ? "\n💾 Saved in PostgreSQL." : "\n⚠️ This change lasts only for the current runtime."),
      { parse_mode: "HTML", reply_markup: accessKeyboard([...allowedUsers].sort()) });
    return;
  }
  const pendingChannel = pendingChannelSetup.get(String(ctx.from.id));
  if (pendingChannel) {
    if (ctx.message.text.trim() === "/cancel") {
      pendingChannelSetup.delete(String(ctx.from.id));
      return ctx.reply("Channel setup cancelled.");
    }
    pendingChannelSetup.delete(String(ctx.from.id));
    try {
      const channelId = await verifyWritableChannel(ctx.message.text.trim());
      await saveChannelConfig(ctx.from.id, pendingChannel.sourceKey, pendingChannel.kind, channelId);
      const panel = await channelPanel(ctx.from.id);
      const kindLabel = pendingChannel.kind === "telegram" ? "video upload" : "FileNext link";
      await ctx.reply("✅ <b>" + sourceTitle(pendingChannel.sourceKey) + " " + kindLabel + " channel configured</b>\n\nChannel: <code>" + escapeHtml(channelId) + "</code>\n\nBEGG verified administrator and posting permissions." +
        (databaseReady ? "\n💾 Saved in PostgreSQL." : "\n⚠️ This setting lasts only for this runtime without PostgreSQL."),
        { parse_mode: "HTML", reply_markup: panel.keyboard });
    } catch (error) {
      await ctx.reply("❌ Could not configure that channel: " + escapeHtml(error.message) + "\n\nTry again with a channel ID or @username, or send /cancel.");
      pendingChannelSetup.set(String(ctx.from.id), pendingChannel);
    }
    return;
  }
  if (ctx.message.text.startsWith("/")) return;
  const messageUrls = extractUrls(ctx.message.text);
  if (messageUrls.length) {
    const modelUrls = messageUrls.filter(isQueueableCollectionUrl);
    const allAreModelPages = modelUrls.length === messageUrls.length;
    if (allAreModelPages && (messageUrls.length > 1 || modelPageQueueRunning.has(ctx.chat.id) || modelPageQueues.has(ctx.chat.id))) {
      return enqueueModelPages(ctx, modelUrls);
    }
  }
  if (pendingSearch.has(ctx.chat.id)) {
    pendingSearch.delete(ctx.chat.id);
    return runSearch(ctx, ctx.message.text);
  }
  await runSearch(ctx, ctx.message.text);
});
bot.callbackQuery(/^source:(xfeed|justporn|watchporn)$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  const key = ctx.callbackQuery.data.split(":")[1];
  selectedSources.set(ctx.chat.id, key);
  pendingSearch.add(ctx.chat.id);
  await ctx.answerCallbackQuery({ text: key + " selected" });
  await editOrReplyText(ctx,
    "✅ <b>" + key + " selected</b>\n\nNow send the keyword you want to search.", { parse_mode: "HTML" });
});
bot.callbackQuery(/^page:/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  const action = ctx.callbackQuery.data.split(":")[1];
  const state = sessions.get(ctx.chat.id);
  if (!state) return ctx.answerCallbackQuery({ text: "Search again to refresh results." });
  if (action === "noop") return ctx.answerCallbackQuery();
  const next = state.index + (action === "next" ? 1 : -1);
  if (next < 0 || next >= state.videos.length) return ctx.answerCallbackQuery({ text: "No more results." });
  await ctx.answerCallbackQuery();
  await showResult(ctx.chat.id, ctx.callbackQuery.message.message_id, next);
});
bot.callbackQuery(/^batch:menu$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  await ctx.answerCallbackQuery();
  const state = sessions.get(ctx.chat.id);
  const available = ["model-collection", "site-collection"].includes(state?.mode) ? state.videos.length : 1000;
  const sizes = [10, 25, 50, 100, 250, 500].filter(size => size < available);
  const keyboard = new InlineKeyboard();
  for (let i = 0; i < sizes.length; i += 2) {
    keyboard.text(sizes[i] + " videos", "batch:run:" + sizes[i]);
    if (sizes[i + 1]) keyboard.text(sizes[i + 1] + " videos", "batch:run:" + sizes[i + 1]);
    keyboard.row();
  }
  if (["model-collection", "site-collection"].includes(state?.mode)) {
    keyboard.text("📥 All " + available + " videos", "batch:run:" + available).row();
  } else {
    keyboard.text("📥 Up to 1000", "batch:run:1000").row();
  }
  keyboard.text("✏️ Custom amount", "batch:custom").row().text("Cancel", "batch:cancel");
  await ctx.api.editMessageReplyMarkup(ctx.chat.id, ctx.callbackQuery.message.message_id, { reply_markup: keyboard });
});
bot.callbackQuery(/^batch:custom$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  const state = sessions.get(ctx.chat.id);
  if (!state?.videos?.length) return ctx.answerCallbackQuery({ text: "Search again first." });
  const max = ["model-collection", "site-collection"].includes(state.mode) ? state.videos.length : 1000;
  pendingBatchSize.set(ctx.chat.id, { userId: String(ctx.from.id), max });
  await ctx.answerCallbackQuery();
  await ctx.reply("✏️ Send how many videos to queue (1–" + max + "). Send /cancel to stop.");
});
bot.callbackQuery(/^batch:run:(\d{1,4})$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  const count = Number(ctx.callbackQuery.data.split(":")[2]);
  const state = sessions.get(ctx.chat.id);
  if (!Number.isInteger(count) || count < 1 || (["model-collection", "site-collection"].includes(state?.mode) && count > state.videos.length)) {
    return ctx.answerCallbackQuery({ text: "Invalid batch size.", show_alert: true });
  }
  await ctx.answerCallbackQuery();
  await runBatch(ctx, count);
});
bot.callbackQuery(/^batch:cancel$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  await ctx.answerCallbackQuery({ text: "Cancelled." });
  const state = sessions.get(ctx.chat.id);
  if (state?.videos?.length) await showResult(ctx.chat.id, ctx.callbackQuery.message.message_id, state.index || 0);
});
bot.callbackQuery(/^cancel:([a-f0-9-]{36})$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  const id = ctx.match[1];
  const task = activeDownloads.get(id);
  if (!task || task.ownerId !== String(ctx.from.id)) return ctx.answerCallbackQuery({ text: "This download is no longer active.", show_alert: true });
  if (task.controller.signal.aborted) return ctx.answerCallbackQuery({ text: "Cancellation already requested." });
  task.controller.abort(new Error("Cancelled by user"));
  if (task.persistentJobId) await store.updateJobRecord(task.persistentJobId, { status: "cancelled", error: "Cancelled by user" }).catch(() => {});
  await ctx.answerCallbackQuery({ text: "Stopping download…" });
});
bot.callbackQuery(/^download:\d+$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  const index = Number(ctx.callbackQuery.data.split(":")[1]);
  await startDownload(ctx, index);
});
bot.catch(error => console.error("Telegram update error:", error));
process.once("SIGINT", () => { uploader.stop(); bot.stop(); store.close().catch(() => {}); });
process.once("SIGTERM", () => { uploader.stop(); bot.stop(); store.close().catch(() => {}); });

console.log("BEGG starting…");
console.log("[BEGG] Runtime: Node.js " + process.version);
console.log("[BEGG] Storage: " + storage);
console.log("[BEGG] Owner Telegram ID: " + OWNER_ID);
console.log("[BEGG] Concurrent download workers: " + downloadConcurrency);
console.log("[BEGG] FileNext upload workers: " + fileNextUploadConcurrency);
console.log("[BEGG] Telegram upload workers: 1 (fixed)");
console.log("[BEGG] Initializing Telegram MTProto uploader…");
try {
  if (store.enabled) {
    await store.initialize();
    databaseReady = true;
    const savedWorkers = await store.getUserSettings(OWNER_ID);
    downloadConcurrency = clampWorkers(savedWorkers.download_workers ?? downloadConcurrency, downloadConcurrency, 5);
    fileNextUploadConcurrency = clampWorkers(savedWorkers.filenext_upload_workers ?? fileNextUploadConcurrency, fileNextUploadConcurrency, 3);
    downloadQueue.concurrency = downloadConcurrency;
    fileNextUploadQueue.concurrency = fileNextUploadConcurrency;
    for (const entry of await store.getAllowedUsers()) {
      if (entry.is_allowed) allowedUsers.add(entry.user_id);
      else if (entry.user_id !== OWNER_ID) allowedUsers.delete(entry.user_id);
    }
  } else {
    console.warn("[BEGG] DATABASE_URL is not set; PostgreSQL persistence is disabled.");
  }
  await uploader.start();
  console.log("[BEGG] Initializing Telegram Bot API polling…");
  const retryTelegramApi = async (label, operation) => {
    let attempt = 0;
    let delayMs = 2000;
    while (true) {
      try {
        return await operation();
      } catch (error) {
        const code = Number(error?.error_code ?? error?.error?.error_code);
        const retryable = code === 429 || code >= 500 || !Number.isFinite(code);
        if (!retryable) throw error;
        attempt += 1;
        const retryAfter = Number(error?.parameters?.retry_after || 0) * 1000;
        const waitMs = Math.max(retryAfter, delayMs);
        console.warn(
          "[BEGG] Telegram " + label + " temporarily unavailable" +
          (Number.isFinite(code) ? " (" + code + ")" : " (network error)") +
          ". Retry " + attempt + " in " + Math.ceil(waitMs / 1000) + "s."
        );
        await new Promise(resolve => setTimeout(resolve, waitMs));
        delayMs = Math.min(delayMs * 2, 30000);
      }
    }
  };

  const me = await retryTelegramApi("Bot API authentication", () => bot.api.getMe());
  botUserId = me.id;
  console.log("[BEGG] Bot authenticated: @" + me.username + " (ID " + me.id + ")");
  await retryTelegramApi("command registration", () => bot.api.setMyCommands([
    { command: "start", description: "Open BEGG Control Center" },
    { command: "help", description: "How to use BEGG" }
  ]));
  console.log("[BEGG] Concurrent long polling starting. Commands remain responsive during downloads.");
  const runner = run(bot, {
    runner: {
      fetch: { allowed_updates: ["message", "callback_query"] }
    }
  });
  console.log("[BEGG] Polling active as @" + me.username + " (concurrent update processing enabled).");
  await runner.task();
} catch (error) {
  console.error("[BEGG] Startup failed:", error);
  uploader.stop();
  await store.close().catch(() => {});
  process.exitCode = 1;
}