import "dotenv/config";
import { Bot, InlineKeyboard } from "grammy";
import PQueue from "p-queue";
import { mkdirSync, unlinkSync } from "node:fs";
import { xfeed } from "./providers/xfeed.js";
import { justPorn } from "./providers/justporn.js";
import { downloadVideo } from "./services/downloader.js";
import { WzgramUploader } from "./services/wzgram.js";
import { escapeHtml, formatBytes, formatDuration, progressMessage, videoCaption } from "./utils/format.js";

for (const key of ["BOT_TOKEN", "API_ID", "API_HASH"]) {
  if (!process.env[key]) throw new Error("Missing environment variable: " + key);
}

const bot = new Bot(process.env.BOT_TOKEN);
const uploader = new WzgramUploader();
const downloadQueue = new PQueue({ concurrency: 1 });
const uploadQueue = new PQueue({ concurrency: 1 });
const sessions = new Map();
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

async function runSearch(ctx, query, source = "xfeed") {
  const provider = source === "justporn" ? justPorn : xfeed;
  const sourceLabel = source === "justporn" ? "JustPorn" : "Xfeed";
  const status = await ctx.reply("🔎 Searching " + sourceLabel + "…");
  try {
    const result = await provider.search(query, 1, resultLimit);
    if (!result.videos.length) {
      await ctx.api.editMessageText(ctx.chat.id, status.message_id, "No results found. Try another keyword.");
      return;
    }
    sessions.set(ctx.chat.id, { query: result.query, source, videos: result.videos, total: result.videos.length, index: 0 });
    await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
    await showResult(ctx.chat.id, null, 0);
  } catch (error) {
    console.error("Search failed:", error);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, "❌ Search failed: " + error.message.slice(0, 250));
  }
}

async function startDownload(ctx, index) {
  const chatId = ctx.chat.id;
  const session = sessions.get(chatId);
  const video = session?.videos[index];
  if (!video) return ctx.answerCallbackQuery({ text: "This result expired. Search again.", show_alert: true });
  await ctx.answerCallbackQuery({ text: "Download queued" });
  const title = escapeHtml(String(video.title).slice(0, 180));
  const status = await ctx.reply(
    "🟡 <b>BEGG · TASK QUEUED</b>\n\n📄 <b>" + title + "</b>\n\n⏳ Waiting for the download worker…",
    { parse_mode: "HTML" }
  );

  const downloadTask = downloadQueue.add(async () => {
    const startedAt = Date.now();
    await ctx.api.editMessageText(chatId, status.message_id,
      "🔎 <b>BEGG · PREPARING DOWNLOAD</b>\n\n📄 <b>" + title + "</b>\n\n🌐 Resolving source and checking media streams…",
      { parse_mode: "HTML" });
    const provider = session.source === "justporn" ? justPorn : xfeed;
    console.log("[BEGG] Resolving", session.source, "video:", video.id, video.url || "");
    await ctx.api.editMessageText(chatId, status.message_id,
      "🔎 <b>BEGG · RESOLVING VIDEO</b>\\n\\n📄 <b>" + title + "</b>\\n\\n🌐 Fetching the video page and extracting its media URL…",
      { parse_mode: "HTML" }).catch(() => {});
    const details = await withTimeout(
      provider.getVideo(video),
      session.source === "justporn" ? 45000 : 60000,
      (session.source === "justporn" ? "JustPorn" : "Source") + " video-page resolution timed out."
    );
    if (!details.directUrl && !details.hlsUrl) throw new Error("The video page loaded, but no downloadable media stream was found.");
    console.log("[BEGG] Media resolved:", details.id, "strategy:", details.downloadStrategy || "yt-dlp",
      "direct:", !!details.directUrl, "HLS:", !!details.hlsUrl);
    await ctx.api.editMessageText(chatId, status.message_id,
      "🟠 <b>BEGG · MEDIA FOUND</b>\\n\\n📄 <b>" + title + "</b>\\n\\n🔗 Media URL extracted. Checking server range support and starting download…",
      { parse_mode: "HTML" }).catch(() => {});
    let lastUpdate = 0;
    const file = await withTimeout(downloadVideo(details, storage, async progress => {
      if (progress.stage) {
        const stageText = progress.stage === "checking-range" ? "Checking whether the media server supports parallel byte-range downloads…" :
          progress.stage === "starting-aria2" ? "Starting aria2 multi-connection download…" :
          progress.stage === "single-stream" ? "Server does not support byte ranges. Starting direct stream…" : "Connecting to media server…";
        await ctx.api.editMessageText(chatId, status.message_id,
          "🟠 <b>BEGG · PREPARING MEDIA TRANSFER</b>\\n\\n📄 <b>" + title + "</b>\\n\\n" + stageText,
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
        detail: "Source: " + (session.source === "justporn" ? "JustPorn" : "Xfeed") + " · Engine: " + (session.source === "justporn" ? "aria2 multi-connection (up to 16)" : "yt-dlp with automatic fallback")
      });
      await ctx.api.editMessageText(chatId, status.message_id, message, { parse_mode: "HTML" }).catch(() => {});
    }), 30 * 60 * 1000, "Download timed out after 30 minutes.");

    const downloadFinishedAt = Date.now();
    await ctx.api.editMessageText(chatId, status.message_id,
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
        await ctx.api.editMessageText(chatId, status.message_id, progressMessage({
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
            await ctx.api.editMessageText(chatId, status.message_id, message, { parse_mode: "HTML" }).catch(() => {});
            lastUpdate = now;
            lastBytes = current;
            lastAt = now;
          }
        });

        const uploadFinishedAt = Date.now();
        unlinkSync(file.path);
        await ctx.api.editMessageText(chatId, status.message_id,
          "🎉 <b>BEGG · DELIVERY COMPLETE</b>\n\n📄 <b>File:</b> " + escapeHtml(file.filename) +
          "\n📦 <b>Verified size:</b> " + formatBytes(file.size) +
          "\n⬇️ <b>Download:</b> " + formatDuration((downloadFinishedAt - startedAt) / 1000) +
          "\n⬆️ <b>Telegram upload:</b> " + formatDuration((uploadFinishedAt - uploadStarted) / 1000) +
          "\n⏱ <b>Total task time:</b> " + formatDuration((uploadFinishedAt - startedAt) / 1000) +
          "\n\n🧹 <b>Colab storage:</b> Temporary file removed",
          { parse_mode: "HTML" });
      });
    } catch (error) {
      console.error("Upload failed:", error);
      await ctx.api.editMessageText(chatId, status.message_id,
        "❌ <b>BEGG · UPLOAD FAILED</b>\n\n📄 <b>File:</b> " + escapeHtml(file.filename) +
        "\n📦 <b>Verified size:</b> " + formatBytes(file.size) +
        "\n💾 <b>File retained:</b> <code>" + escapeHtml(file.path) + "</code>" +
        "\n\n<code>" + escapeHtml(String(error.message).slice(0, 500)) + "</code>",
        { parse_mode: "HTML" }).catch(() => {});
    }
  }).catch(async error => {
    console.error("Download failed:", error);
    await ctx.api.editMessageText(chatId, status.message_id,
      "❌ <b>BEGG · DOWNLOAD FAILED</b>\n\n📄 <b>" + title + "</b>" +
      "\n\n<code>" + escapeHtml(String(error.message).slice(0, 500)) + "</code>",
      { parse_mode: "HTML" }).catch(() => {});
  });
}

bot.command("start", async ctx => {
  if (!isAllowed(ctx)) return ctx.reply("Access denied.");
  await ctx.reply("🎬 <b>BEGG · Justp</b>\nSearch videos and receive them directly in Telegram.\n\n<code>/search keyword</code> — Xfeed\n<code>/justporn keyword</code> — JustPorn\n<code>/help</code> — show commands", { parse_mode: "HTML" });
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
  await runSearch(ctx, query, "justporn");
});
bot.command("help", async ctx => {
  if (!isAllowed(ctx)) return;
  await ctx.reply("🎬 BEGG · Justp commands\n/search keyword — search Xfeed\n/justporn keyword — search JustPorn\n/start — open bot\n/help — show commands");
});
bot.on("message:text", async ctx => {
  if (!isAllowed(ctx) || ctx.message.text.startsWith("/")) return;
  await runSearch(ctx, ctx.message.text);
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
    { command: "search", description: "Search Xfeed videos" },
    { command: "justporn", description: "Search JustPorn videos" },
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
