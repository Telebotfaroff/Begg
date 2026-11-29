import "dotenv/config";
import { Bot, InlineKeyboard } from "grammy";
import PQueue from "p-queue";
import { mkdirSync, unlinkSync } from "node:fs";
import { xfeed } from "./providers/xfeed.js";
import { downloadVideo } from "./services/downloader.js";
import { WzgramUploader } from "./services/wzgram.js";
import { formatBytes, videoCaption } from "./utils/format.js";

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

function keyboardFor(index, count) {
  return new InlineKeyboard()
    .text("⬅️ Previous", "page:prev")
    .text((index + 1) + "/" + count, "page:noop")
    .text("Next ➡️", "page:next").row()
    .text("⬇️ Download", "download:" + index);
}

async function showResult(chatId, messageId, index) {
  const state = sessions.get(chatId);
  if (!state?.videos.length) return;
  const nextIndex = Math.max(0, Math.min(index, state.videos.length - 1));
  state.index = nextIndex;
  const video = state.videos[nextIndex];
  const caption = videoCaption(video, nextIndex, state.total);
  const reply_markup = keyboardFor(nextIndex, state.videos.length);

  if (messageId && video.thumbnail) {
    try {
      await bot.api.editMessageMedia(chatId, messageId, {
        type: "photo", media: video.thumbnail, caption, parse_mode: "HTML"
      }, { reply_markup });
      return;
    } catch (error) {
      console.error("Card media edit failed:", error.message);
    }
  } else if (messageId) {
    try {
      await bot.api.editMessageCaption(chatId, messageId, { caption, parse_mode: "HTML", reply_markup });
      return;
    } catch (error) {
      console.error("Card caption edit failed:", error.message);
    }
  }

  if (video.thumbnail) {
    await bot.api.sendPhoto(chatId, video.thumbnail, { caption, parse_mode: "HTML", reply_markup });
  } else {
    await bot.api.sendMessage(chatId, caption, { parse_mode: "HTML", reply_markup });
  }
}

async function runSearch(ctx, query) {
  const status = await ctx.reply("🔎 Searching Xfeed…");
  try {
    const result = await xfeed.search(query, 1, resultLimit);
    if (!result.videos.length) {
      await ctx.api.editMessageText(ctx.chat.id, status.message_id, "No results found. Try another keyword.");
      return;
    }
    sessions.set(ctx.chat.id, { query: result.query, videos: result.videos, total: result.videos.length, index: 0 });
    await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
    await showResult(ctx.chat.id, null, 0);
  } catch (error) {
    console.error("Search failed:", error);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, "❌ Search failed: " + error.message.slice(0, 250));
  }
}

async function startDownload(ctx, index) {
  const chatId = ctx.chat.id;
  const video = sessions.get(chatId)?.videos[index];
  if (!video) return ctx.answerCallbackQuery({ text: "This result expired. Search again.", show_alert: true });
  await ctx.answerCallbackQuery({ text: "Download queued" });
  const status = await ctx.reply("⏳ Queued: " + video.title.slice(0, 140));

  const downloadTask = downloadQueue.add(async () => {
    await ctx.api.editMessageText(chatId, status.message_id, "⬇️ Resolving video and downloading to Colab…");
    const details = await xfeed.getVideo(video);
    let lastDownloadUpdate = 0;
    const file = await downloadVideo(details, storage, async ({ current, total, unit }) => {
      const now = Date.now();
      if (now - lastDownloadUpdate < 2500) return;
      lastDownloadUpdate = now;
      const percent = total ? Math.floor(current * 100 / total) : 0;
      const progressText = unit === "time"
        ? Math.floor(current / 60) + ":" + String(current % 60).padStart(2, "0") + " / " + Math.floor(total / 60) + ":" + String(total % 60).padStart(2, "0")
        : formatBytes(current) + " / " + (total ? formatBytes(total) : "unknown");
      await ctx.api.editMessageText(chatId, status.message_id,
        "⬇️ Downloading… " + (total ? percent + "%" : "") + "\n" + progressText).catch(() => {});
    });
    return { details, file };
  });

  downloadTask.then(({ details, file }) => {
    uploadQueue.add(async () => {
      await ctx.api.editMessageText(chatId, status.message_id, "⬆️ Uploading with WZGram…\n📦 " + formatBytes(file.size));
      let lastUpdate = 0;
      await uploader.upload({
        chatId, path: file.path, caption: details.title,
        duration: details.durationSeconds || Math.round(file.metadata?.duration || 0), width: details.width || file.metadata?.width, height: details.height || file.metadata?.height,
        thumbnail: details.thumbnail,
        onProgress: async (current, total) => {
          const now = Date.now();
          if (now - lastUpdate < 2500 && current < total) return;
          lastUpdate = now;
          const percent = total ? Math.floor(current * 100 / total) : 0;
          await ctx.api.editMessageText(chatId, status.message_id,
            "⬆️ Uploading with WZGram… " + percent + "%\n" +
            formatBytes(current) + " / " + formatBytes(total)).catch(() => {});
        }
      });
      unlinkSync(file.path);
      await ctx.api.editMessageText(chatId, status.message_id, "✅ Uploaded successfully.\n🧹 Temporary file removed (" + formatBytes(file.size) + ").");
    }).catch(async error => {
      console.error("Upload failed:", error);
      await ctx.api.editMessageText(chatId, status.message_id, "❌ Upload failed: " + error.message.slice(0, 600)).catch(() => {});
    });
  }).catch(async error => {
    console.error("Download failed:", error);
    await ctx.api.editMessageText(chatId, status.message_id, "❌ Download failed: " + error.message.slice(0, 600)).catch(() => {});
  });
}

bot.command("start", async ctx => {
  if (!isAllowed(ctx)) return ctx.reply("Access denied.");
  await ctx.reply("🎬 <b>BEGG</b>\nSearch videos and receive them directly in Telegram.\n\nUse <code>/search keyword</code> to begin.", { parse_mode: "HTML" });
});
bot.command("search", async ctx => {
  if (!isAllowed(ctx)) return;
  const query = ctx.match?.trim();
  if (!query) return ctx.reply("Usage: /search keyword");
  await runSearch(ctx, query);
});
bot.command("help", async ctx => {
  if (!isAllowed(ctx)) return;
  await ctx.reply("Commands:\n/search keyword — search videos\n/start — open BEGG");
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
await uploader.start();
await bot.start();
