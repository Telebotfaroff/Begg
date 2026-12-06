import "dotenv/config";
import { Bot, InlineKeyboard } from "grammy";
import PQueue from "p-queue";
import { mkdirSync, unlinkSync } from "node:fs";
import { justPorn } from "./providers/justporn.js";
import { downloadVideo } from "./services/downloader.js";
import { WzgramUploader } from "./services/wzgram.js";
import { escapeHtml, formatBytes, formatDuration, progressMessage, videoCaption } from "./utils/format.js";
import { createTelegramStatusEditor } from "./utils/telegram-status.js";

for (const key of ["BOT_TOKEN", "API_ID", "API_HASH"]) {
  if (!process.env[key]) throw new Error("Missing environment variable: " + key);
}

const bot = new Bot(process.env.BOT_TOKEN);
const uploader = new WzgramUploader();
const downloadQueue = new PQueue({ concurrency: 1 });
const uploadQueue = new PQueue({ concurrency: 1 });
const sessions = new Map();
const catalogSessions = new Map();
const storage = process.env.DOWNLOAD_DIR || "/content/begg-storage";
const resultLimit = Math.max(1, Math.min(10, Number(process.env.SEARCH_RESULT_LIMIT || 10)));
const allowedUsers = new Set((process.env.ALLOWED_USERS || "").split(",").map(v => v.trim()).filter(Boolean));
mkdirSync(storage, { recursive: true });

const isAllowed = ctx => !allowedUsers.size || allowedUsers.has(String(ctx.from?.id || ""));
const makeBar = (index, count) => new InlineKeyboard()
  .text("⬅️ Previous", "page:prev").text((index + 1) + "/" + count, "page:noop").text("Next ➡️", "page:next").row()
  .text("⬇️ Download", "download:" + index);

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); })
  ]).finally(() => clearTimeout(timer));
}

async function showResult(chatId, messageId, index) {
  const state = sessions.get(chatId);
  if (!state?.videos.length) return;
  const nextIndex = Math.max(0, Math.min(index, state.videos.length - 1));
  state.index = nextIndex;
  const video = state.videos[nextIndex];
  const caption = videoCaption(video, nextIndex, state.total);
  const reply_markup = makeBar(nextIndex, state.videos.length);
  if (messageId && video.thumbnail) {
    try {
      await bot.api.editMessageMedia(chatId, messageId, { type: "photo", media: video.thumbnail, caption, parse_mode: "HTML" }, { reply_markup });
      return;
    } catch (error) { console.error("Card media edit failed:", error.message); }
  } else if (messageId) {
    try {
      await bot.api.editMessageCaption(chatId, messageId, { caption, parse_mode: "HTML", reply_markup });
      return;
    } catch (error) { console.error("Card caption edit failed:", error.message); }
  }
  if (video.thumbnail) await bot.api.sendPhoto(chatId, video.thumbnail, { caption, parse_mode: "HTML", reply_markup });
  else await bot.api.sendMessage(chatId, caption, { parse_mode: "HTML", reply_markup });
}

async function runSearch(ctx, query) {
  const provider = justPorn;
  const sourceLabel = "JustPorn";
  const status = await ctx.reply("🔎 Searching " + sourceLabel + "…");
  try {
    const result = await provider.search(query, 1, resultLimit);
    if (!result.videos.length) {
      await ctx.api.editMessageText(ctx.chat.id, status.message_id, "No results found. Try another keyword.");
      return;
    }
    sessions.set(ctx.chat.id, { query: result.query, source: "justporn", videos: result.videos, total: result.videos.length, index: 0 });
    await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
    await showResult(ctx.chat.id, null, 0);
  } catch (error) {
    console.error("Search failed:", error);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, "❌ Search failed: " + error.message.slice(0, 250));
  }
}

async function startDownload(ctx, index, options = {}) {
  const chatId = ctx.chat.id;
  const session = options.session || sessions.get(chatId);
  const video = session?.videos[index];
  if (!video) return ctx.answerCallbackQuery({ text: "This result expired. Search again.", show_alert: true });
  if (options.ack !== false) await ctx.answerCallbackQuery({ text: "Download queued" });
  const title = escapeHtml(String(video.title).slice(0, 180));
  const status = await ctx.reply(
    "🟡 <b>BEGG · TASK QUEUED</b>\n\n📄 <b>" + title + "</b>\n\n⏳ Waiting for the download worker…",
    { parse_mode: "HTML" }
  );
  const statusEditor = createTelegramStatusEditor(ctx.api, chatId, status.message_id, { minIntervalMs: 1100 });

  const downloadTask = downloadQueue.add(async () => {
    const startedAt = Date.now();
    await statusEditor.editMessageText(chatId, status.message_id,
      "🔎 <b>BEGG · PREPARING DOWNLOAD</b>\n\n📄 <b>" + title + "</b>\n\n🌐 Resolving source and checking media streams…",
      { parse_mode: "HTML" });
    const provider = justPorn;
    console.log("[BEGG] Resolving", session.source, "video:", video.id, video.url || "");
    await statusEditor.editMessageText(chatId, status.message_id,
      "🔎 <b>BEGG · RESOLVING VIDEO</b>\n\n📄 <b>" + title + "</b>\n\n🌐 Fetching the video page and extracting its media URL…",
      { parse_mode: "HTML" }).catch(() => {});
    let details, file, lastUpdate = 0;
    for (let attempt = 1; attempt <= 2; attempt++) {
      details = await withTimeout(provider.getVideo(video), 45000, "JustPorn video-page resolution timed out.");
      if (!details.directUrl && !details.hlsUrl) throw new Error("The video page loaded, but no downloadable media stream was found.");
      console.log("[BEGG] Media resolved:", details.id, "attempt:", attempt, "strategy:", details.downloadStrategy || "aria2/axios",
        "direct:", !!details.directUrl, "HLS:", !!details.hlsUrl);
      await statusEditor.editMessageText(chatId, status.message_id,
        "🟠 <b>BEGG · MEDIA FOUND</b>\n\n📄 <b>" + title + "</b>\n\n🔗 Media URL extracted. Checking server range support and starting download…",
        { parse_mode: "HTML" }).catch(() => {});
      lastUpdate = 0;
      try {
        file = await withTimeout(downloadVideo(details, storage, async progress => {
      if (progress.stage) {
        const stageText = progress.stage === "checking-range" ? "Checking whether the media server supports parallel byte-range downloads…" :
          progress.stage === "starting-aria2" ? "Starting aria2 multi-connection download…" :
          progress.stage === "single-stream" ? "Server does not support byte ranges. Starting direct stream…" : "Connecting to media server…";
        await statusEditor.editMessageText(chatId, status.message_id,
          "🟠 <b>BEGG · PREPARING MEDIA TRANSFER</b>\n\n📄 <b>" + title + "</b>\n\n" + stageText,
          { parse_mode: "HTML" }).catch(() => {});
        return;
      }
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
        status: "Downloading to Colab",
        detail: "Source: " + "JustPorn" + " · Engine: aria2 multi-connection (" + (process.env.DOWNLOAD_CONNECTIONS || "8") + " connections)"
      });
      await statusEditor.editMessageText(chatId, status.message_id, message, { parse_mode: "HTML" }).catch(() => {});

        }), 30 * 60 * 1000, "Download timed out after 30 minutes.");
        break;
      } catch (error) {
        console.warn("[BEGG] Download attempt " + attempt + " failed:", error.message);
        if (attempt === 2) throw error;
        await statusEditor.editMessageText(chatId, status.message_id,
          "🔄 <b>BEGG · REFRESHING MEDIA URL</b>\n\n📄 <b>" + title + "</b>\n\nThe first response was invalid. Fetching a fresh JustPorn player URL and retrying…",
          { parse_mode: "HTML" }).catch(() => {});
      }
    }
    if (!file) throw new Error("JustPorn download failed validation.");

    const downloadFinishedAt = Date.now();
    await statusEditor.editMessageText(chatId, status.message_id,
      "✅ <b>DOWNLOAD COMPLETE</b>\n\n📄 <b>" + escapeHtml(file.filename) +
      "</b>\n📦 <b>Verified size:</b> " + formatBytes(file.size) +
      "\n⏱ <b>Download time:</b> " + formatDuration((downloadFinishedAt - startedAt) / 1000) +
      "\n\n⏳ Waiting for Telegram upload worker…",
      { parse_mode: "HTML" }).catch(() => {});
    return { details, file, startedAt, downloadFinishedAt };
  });

  downloadTask.then(async ({ details, file, startedAt, downloadFinishedAt }) => {
    try {
      await uploadQueue.add(async () => {
        const uploadStarted = Date.now();
        let lastUpdate = 0, lastBytes = 0, lastAt = uploadStarted;
        await statusEditor.editMessageText(chatId, status.message_id, progressMessage({
          phase: "upload",
          filename: file.filename,
          current: 0,
          total: file.size,
          speed: 0,
          eta: null,
          elapsed: 0,
          status: "Starting Telegram transfer",
          detail: "Destination: Telegram · Transport: WZGram MTProto"
        }), { parse_mode: "HTML" }).catch(() => {});

        await uploader.upload({
          chatId,
          path: file.path,
          caption: details.title,
          duration: details.durationSeconds || Math.round(file.metadata?.duration || 0),
          width: details.width || file.metadata?.width,
          height: details.height || file.metadata?.height,
          thumbnail: details.thumbnail,
          onProgress: async (current, total) => {
            const now = Date.now();
            if (now - lastUpdate < 4000 && current < total) return;
            const speed = (current - lastBytes) / Math.max(0.25, (now - lastAt) / 1000);
            const actualTotal = total || file.size;
            const message = progressMessage({
              phase: "upload",
              filename: file.filename,
              current,
              total: actualTotal,
              speed,
              eta: speed > 0 ? Math.max(0, actualTotal - current) / speed : null,
              elapsed: (now - uploadStarted) / 1000,
              status: "Transferring to Telegram",
              detail: "WZGram MTProto · Colab temporary storage"
            });
            await statusEditor.editMessageText(chatId, status.message_id, message, { parse_mode: "HTML" }).catch(() => {});
            lastUpdate = now;
            lastBytes = current;
            lastAt = now;
          }
        });

        const uploadFinishedAt = Date.now();
        unlinkSync(file.path);
        const completionMessage =
          "🎉 <b>BEGG · DELIVERY COMPLETE</b>\\n\\n📄 <b>File:</b> " + escapeHtml(file.filename) +
          "\\n📦 <b>Verified size:</b> " + formatBytes(file.size) +
          "\\n⬇️ <b>Download:</b> " + formatDuration((downloadFinishedAt - startedAt) / 1000) +
          "\\n⬆️ <b>Telegram upload:</b> " + formatDuration((uploadFinishedAt - uploadStarted) / 1000) +
          "\\n⏱ <b>Total task time:</b> " + formatDuration((uploadFinishedAt - startedAt) / 1000) +
          "\\n\\n🧹 <b>Colab storage:</b> Temporary file removed";
        console.log("[BEGG] Telegram upload completed; finalizing status notification.");
        const notificationUpdated = await withTimeout(
          statusEditor.editMessageText(chatId, status.message_id, completionMessage, { parse_mode: "HTML" }),
          15000,
          "Telegram completion status update timed out."
        ).catch(error => {
          console.error("[BEGG] Completion status edit timed out or failed:", error.message);
          return false;
        });
        if (!notificationUpdated) {
          await withTimeout(
            bot.api.sendMessage(chatId, completionMessage, { parse_mode: "HTML" }),
            15000,
            "Telegram completion notification send timed out."
          );
          console.log("[BEGG] Sent a separate Telegram delivery-complete notification.");
        } else {
          console.log("[BEGG] Telegram delivery-complete status updated.");
        }
      });
    } catch (error) {
      console.error("Upload failed:", error);
      await statusEditor.editMessageText(chatId, status.message_id,
        "❌ <b>BEGG · UPLOAD FAILED</b>\n\n📄 <b>File:</b> " + escapeHtml(file.filename) +
        "\n📦 <b>Verified size:</b> " + formatBytes(file.size) +
        "\n💾 <b>File retained:</b> <code>" + escapeHtml(file.path) + "</code>" +
        "\n\n<code>" + escapeHtml(String(error.message).slice(0, 500)) + "</code>",
        { parse_mode: "HTML" }).catch(() => {});
    }
  }).catch(async error => {
    console.error("Download failed:", error);
    await statusEditor.editMessageText(chatId, status.message_id,
      "❌ <b>BEGG · DOWNLOAD FAILED</b>\n\n📄 <b>" + title + "</b>" +
      "\n\n<code>" + escapeHtml(String(error.message).slice(0, 500)) + "</code>",
      { parse_mode: "HTML" }).catch(() => {});
  });
}


const CATALOG_PAGE_SIZE = 8;
const catalogPageCount = state => Math.max(1, Math.ceil((state.entries?.length || 0) / CATALOG_PAGE_SIZE));

function catalogKeyboard(state) {
  const kb = new InlineKeyboard();
  if (state.mode === "directory") {
    const pageCount = catalogPageCount(state);
    const start = state.page * CATALOG_PAGE_SIZE;
    for (let i = start; i < Math.min(start + CATALOG_PAGE_SIZE, state.entries.length); i++) {
      const item = state.entries[i];
      kb.text((item.title || "Untitled").slice(0, 48), "catalog:open:" + i).row();
    }
    kb.text("⬅️", "catalog:dirprev").text((state.page + 1) + "/" + pageCount, "catalog:noop").text("➡️", "catalog:dirnext").row();
    kb.text(state.kind === "categories" ? "Browse models" : "Browse categories",
      state.kind === "categories" ? "catalog:models" : "catalog:categories").row();
    return kb;
  }

  const start = state.viewPage * CATALOG_PAGE_SIZE;
  for (let i = start; i < Math.min(start + CATALOG_PAGE_SIZE, state.videos.length); i++) {
    const video = state.videos[i];
    const selected = state.selected.has(i);
    kb.text((selected ? "☑ " : "☐ ") + String(video.title || "Untitled").slice(0, 40), "catalog:toggle:" + i).row();
  }
  const pageCount = Math.max(1, Math.ceil(state.videos.length / CATALOG_PAGE_SIZE));
  kb.text("Select page", "catalog:selectpage").text("Select all loaded", "catalog:selectall").row();
  kb.text("Clear", "catalog:clear").text("Queue (" + state.selected.size + ")", "catalog:queue").row();
  kb.text("⬅️", "catalog:vprev").text((state.viewPage + 1) + "/" + pageCount, "catalog:noop").text("➡️", "catalog:vnext").row();
  if (state.hasNext) kb.text("Load next website page", "catalog:fetchnext").row();
  kb.text("Back to list", "catalog:back").row();
  return kb;
}

async function renderCatalog(ctx, state, edit = false) {
  let body;
  if (state.mode === "directory") {
    body = "📚 <b>JustPorn " + (state.kind === "models" ? "Models" : "Categories") + "</b>\nChoose one to browse its videos.\n\n" +
      "Items: <b>" + state.entries.length + "</b> · Page <b>" + (state.page + 1) + "/" + catalogPageCount(state) + "</b>";
  } else {
    const start = state.viewPage * CATALOG_PAGE_SIZE;
    const visible = state.videos.slice(start, start + CATALOG_PAGE_SIZE);
    body = "📂 <b>" + escapeHtml(state.title) + "</b>\n" +
      "Website page: <b>" + state.sitePage + "</b> · Loaded videos: <b>" + state.videos.length + "</b>\n" +
      "Selected: <b>" + state.selected.size + "</b>\n\n" +
      visible.map((v, i) => (state.selected.has(start + i) ? "☑ " : "☐ ") + escapeHtml(String(v.title).slice(0, 90))).join("\n");
    if (!visible.length) body += "\nNo videos found on this page.";
    body += "\n\nTap a video button to toggle its selection. Queue selected videos when ready.";
  }
  const reply_markup = catalogKeyboard(state);
  if (edit && state.messageId) {
    await ctx.api.editMessageText(ctx.chat.id, state.messageId, body, { parse_mode: "HTML", reply_markup });
  } else {
    const sent = await ctx.reply(body, { parse_mode: "HTML", reply_markup });
    state.messageId = sent.message_id;
  }
}

async function openCatalog(ctx, kind) {
  const status = await ctx.reply("🔎 Loading JustPorn " + kind + "…");
  try {
    const result = await justPorn.getDirectory(kind);
    if (!result.entries.length) throw new Error("No " + kind + " were found.");
    const state = { mode: "directory", kind: result.kind, entries: result.entries, page: 0, messageId: null };
    catalogSessions.set(ctx.chat.id, state);
    await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
    await renderCatalog(ctx, state);
  } catch (error) {
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, "❌ Could not load " + kind + ": " + escapeHtml(error.message), { parse_mode: "HTML" }).catch(() => {});
  }
}

async function openCatalogItem(ctx, state, index) {
  const item = state.entries[index];
  if (!item) return ctx.answerCallbackQuery({ text: "That item is no longer available." });
  await ctx.answerCallbackQuery({ text: "Loading videos…" });
  await ctx.api.editMessageText(ctx.chat.id, state.messageId,
    "🔎 Loading videos from <b>" + escapeHtml(item.title) + "</b>…", { parse_mode: "HTML" }).catch(() => {});
  try {
    const result = await justPorn.getCollection(state.kind, item.url, 1, 100);
    const next = { mode: "videos", kind: state.kind, item, title: result.title || item.title,
      collectionUrl: item.url, videos: result.videos, selected: new Set(), viewPage: 0,
      sitePage: 1, hasNext: result.hasNext, messageId: state.messageId };
    catalogSessions.set(ctx.chat.id, next);
    await renderCatalog(ctx, next, true);
  } catch (error) {
    await ctx.api.editMessageText(ctx.chat.id, state.messageId,
      "❌ Could not load videos: " + escapeHtml(error.message), { parse_mode: "HTML" }).catch(() => {});
  }
}

async function handleCatalogCallback(ctx) {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  const state = catalogSessions.get(ctx.chat.id);
  const parts = ctx.callbackQuery.data.split(":");
  const action = parts[1];
  if (action === "noop") return ctx.answerCallbackQuery();
  if (action === "categories" || action === "models") {
    await ctx.answerCallbackQuery();
    return openCatalog(ctx, action);
  }
  if (!state) return ctx.answerCallbackQuery({ text: "Open /categories or /models again." });
  if (action === "open") return openCatalogItem(ctx, state, Number(parts[2]));
  if (action === "dirprev" || action === "dirnext") {
    const next = state.page + (action === "dirnext" ? 1 : -1);
    if (next < 0 || next >= catalogPageCount(state)) return ctx.answerCallbackQuery({ text: "No more items." });
    state.page = next;
  } else if (state.mode === "videos") {
    if (action === "toggle") {
      const index = Number(parts[2]);
      if (!Number.isInteger(index) || !state.videos[index]) return ctx.answerCallbackQuery({ text: "Video not found." });
      state.selected.has(index) ? state.selected.delete(index) : state.selected.add(index);
    } else if (action === "vprev" || action === "vnext") {
      const max = Math.max(0, Math.ceil(state.videos.length / CATALOG_PAGE_SIZE) - 1);
      const next = state.viewPage + (action === "vnext" ? 1 : -1);
      if (next < 0 || next > max) return ctx.answerCallbackQuery({ text: "No more videos." });
      state.viewPage = next;
    } else if (action === "selectpage") {
      const start = state.viewPage * CATALOG_PAGE_SIZE;
      for (let i = start; i < Math.min(start + CATALOG_PAGE_SIZE, state.videos.length); i++) state.selected.add(i);
    } else if (action === "selectall") {
      for (let i = 0; i < state.videos.length; i++) state.selected.add(i);
    } else if (action === "clear") {
      state.selected.clear();
    } else if (action === "fetchnext") {
      if (!state.hasNext) return ctx.answerCallbackQuery({ text: "No more website pages." });
      await ctx.answerCallbackQuery({ text: "Fetching next website page…" });
      try {
        const result = await justPorn.getCollection(state.kind, state.collectionUrl, state.sitePage + 1, 100);
        const seen = new Set(state.videos.map(v => String(v.id)));
        for (const video of result.videos) if (!seen.has(String(video.id))) state.videos.push(video);
        state.sitePage++;
        state.hasNext = result.hasNext;
        state.viewPage = Math.max(0, Math.ceil(state.videos.length / CATALOG_PAGE_SIZE) - 1);
      } catch (error) {
        await ctx.api.editMessageText(ctx.chat.id, state.messageId, "❌ Next page failed: " + escapeHtml(error.message), { parse_mode: "HTML" }).catch(() => {});
        return;
      }
    } else if (action === "queue") {
      const chosen = [...state.selected].sort((a, b) => a - b).map(i => state.videos[i]).filter(Boolean);
      if (!chosen.length) return ctx.answerCallbackQuery({ text: "Select at least one video first.", show_alert: true });
      await ctx.answerCallbackQuery({ text: chosen.length + " videos queued" });
      const bulkSession = { source: "justporn", videos: chosen, total: chosen.length };
      for (let i = 0; i < chosen.length; i++) await startDownload(ctx, i, { session: bulkSession, ack: false });
      state.selected.clear();
      await ctx.api.editMessageText(ctx.chat.id, state.messageId,
        "🟢 <b>" + chosen.length + " videos added to the download queue.</b>\n\nThey will download and upload one by one using the existing BEGG workers.", { parse_mode: "HTML" }).catch(() => {});
      return;
    } else if (action === "back") {
      const directory = await justPorn.getDirectory(state.kind);
      const next = { mode: "directory", kind: state.kind, entries: directory.entries, page: 0, messageId: state.messageId };
      catalogSessions.set(ctx.chat.id, next);
      await ctx.answerCallbackQuery();
      return renderCatalog(ctx, next, true);
    }
  }
  await ctx.answerCallbackQuery();
  await renderCatalog(ctx, state, true);
}

bot.command("start", async ctx => {
  if (!isAllowed(ctx)) return ctx.reply("Access denied.");
  await ctx.reply("🎬 <b>BEGG · Justp</b>\nSearch JustPorn videos and receive them directly in Telegram.\n\n<code>/search keyword</code> — search JustPorn\n<code>/justporn keyword</code> — search JustPorn\n<code>/categories</code> — browse categories + bulk select\n<code>/models</code> — browse models + bulk select\n<code>/help</code> — show commands", { parse_mode: "HTML" });
});
bot.command("search", async ctx => {
  if (!isAllowed(ctx)) return;
  const query = ctx.match?.trim();
  if (!query) return ctx.reply("Usage: /search keyword");
  await runSearch(ctx, query);
});
bot.command("justporn", async ctx => {
  if (!isAllowed(ctx)) return;
  const query = ctx.match?.trim();
  if (!query) return ctx.reply("Usage: /justporn keyword");
  await runSearch(ctx, query);
});
bot.command("categories", async ctx => { if (isAllowed(ctx)) await openCatalog(ctx, "categories"); });
bot.command("models", async ctx => { if (isAllowed(ctx)) await openCatalog(ctx, "models"); });
bot.command("help", async ctx => {
  if (!isAllowed(ctx)) return;
  await ctx.reply("🎬 BEGG · Justp commands\n/search keyword — search JustPorn\n/justporn keyword — search JustPorn\n/categories — browse categories and bulk-download videos\n/models — browse models and bulk-download videos\n/start — open bot\n/help — show commands");
});
bot.on("message:text", async ctx => {
  if (!isAllowed(ctx) || ctx.message.text.startsWith("/")) return;
  await runSearch(ctx, ctx.message.text);
});
bot.callbackQuery(/^catalog:/, handleCatalogCallback);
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
bot.callbackQuery(/^download:\d+$/, async ctx => {
  if (!isAllowed(ctx)) return ctx.answerCallbackQuery({ text: "Access denied." });
  await startDownload(ctx, Number(ctx.callbackQuery.data.split(":")[1]));
});
bot.catch(error => console.error("Telegram update error:", error));
process.once("SIGINT", () => { uploader.stop(); bot.stop(); });
process.once("SIGTERM", () => { uploader.stop(); bot.stop(); });

console.log("BEGG starting…");
console.log("[BEGG] Runtime: Node.js " + process.version);
console.log("[BEGG] Storage: " + storage);
console.log("[BEGG] Initializing Telegram MTProto uploader…");
try {
  await uploader.start();
  console.log("[BEGG] Initializing Telegram Bot API polling…");
  await bot.api.setMyCommands([
    { command: "start", description: "Open BEGG" },
    { command: "search", description: "Search JustPorn videos" },
    { command: "justporn", description: "Search JustPorn videos" },
    { command: "categories", description: "Browse JustPorn categories" },
    { command: "models", description: "Browse JustPorn models" },
    { command: "help", description: "Show available commands" }
  ]);
  const me = await bot.api.getMe();
  console.log("[BEGG] Bot authenticated: @" + me.username + " (ID " + me.id + ")");
  console.log("[BEGG] Long polling started. Send /start to the bot.");
  await bot.start({
    onStart: info => console.log("[BEGG] Polling active as @" + info.username),
    allowed_updates: ["message", "callback_query"]
  });
} catch (error) {
  console.error("[BEGG] Startup failed:", error);
  uploader.stop();
  process.exitCode = 1;
}
