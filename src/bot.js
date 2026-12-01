import "dotenv/config";
import { Bot, InlineKeyboard } from "grammy";
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, existsSync, unlinkSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { getVideoDetails, normalizeUrl } from "./providers/watchporn.js";

const execFileAsync = promisify(execFile);
const required = ["BOT_TOKEN", "API_ID", "API_HASH"];
for (const key of required) if (!process.env[key]) throw new Error("Missing " + key);
const bot = new Bot(process.env.BOT_TOKEN);
const storage = process.env.STORAGE_DIR || "/var/tmp/begg-watchporn";
mkdirSync(storage, { recursive: true });
const allowed = new Set((process.env.ALLOWED_USER_IDS || "").split(",").map(x => x.trim()).filter(Boolean));
const destination = process.env.DESTINATION_CHAT_ID || "";
let busy = false;
const pending = new Map();
const qualitySelections = new Map();

function sendWorker(payload, onProgress) {
  return new Promise((resolve, reject) => {
    const jobId = randomUUID();
    const timeout = setTimeout(() => {
      pending.delete(jobId);
      reject(new Error("Telegram upload timed out."));
    }, 6 * 60 * 60 * 1000);
    pending.set(jobId, {
      onProgress,
      resolve: value => { clearTimeout(timeout); resolve(value); },
      reject: error => { clearTimeout(timeout); reject(error); }
    });
    worker.stdin.write(JSON.stringify({ ...payload, jobId }) + "\n", error => {
      if (error) {
        clearTimeout(timeout);
        pending.delete(jobId);
        reject(error);
      }
    });
  });
}

const worker = spawn(process.env.PYTHON || "python3", ["-u", "worker/wzgram_uploader.py"], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, WZGRAM_SESSION_NAME: process.env.WZGRAM_SESSION_NAME || "watchporn_bot" }
});
worker.stdout.setEncoding("utf8");
let buffer = "";
worker.stdout.on("data", chunk => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop() || "";
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      if (event.event === "ready") console.log("[WZGram] Ready");
      const item = pending.get(String(event.job_id));
      if (event.event === "progress" && item?.onProgress) item.onProgress(Number(event.current) || 0, Number(event.total) || 0);
      if (event.event === "success" || event.event === "failure") {
        if (item) {
          pending.delete(String(event.job_id));
          event.event === "success" ? item.resolve(event) : item.reject(new Error(event.error || "Upload failed"));
        }
      }
    } catch { console.log("[WZGram]", line); }
  }
});
worker.on("exit", code => {
  console.error("[WZGram] Worker exited:", code);
  for (const item of pending.values()) item.reject(new Error("WZGram worker stopped."));
  pending.clear();
});

function authorized(ctx) {
  return allowed.size === 0 || allowed.has(String(ctx.from?.id));
}
function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value, index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index++; }
  return `${size.toFixed(index === 0 ? 0 : 2)} ${units[index]}`;
}
function progressBar(percent, width = 12) {
  const filled = Math.max(0, Math.min(width, Math.round(percent / 100 * width)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}
function progressText(stage, current, total, speed) {
  const percent = total > 0 ? Math.min(100, current / total * 100) : 0;
  const amount = total > 0 ? `${formatBytes(current)} / ${formatBytes(total)}` : `${formatBytes(current)} downloaded`;
  return `${stage} ${progressBar(percent)} ${total > 0 ? percent.toFixed(1) + "%" : ""}\n📦 ${amount}\n⚡ ${formatBytes(speed)}/s`;
}
function createProgressReporter(ctx, messageId, title, stage) {
  let lastEdit = 0, lastBytes = 0, lastTime = Date.now(), lastPercent = -1, queued = null, timer = null;
  const render = async (current, total, force = false) => {
    const now = Date.now();
    const elapsed = Math.max((now - lastTime) / 1000, 0.001);
    const speed = Math.max(0, current - lastBytes) / elapsed;
    const percent = total > 0 ? Math.floor(current / total * 100) : -1;
    lastBytes = current; lastTime = now;
    if (!force && now - lastEdit < 2500 && percent === lastPercent) return;
    lastEdit = now; lastPercent = percent;
    const body = `${stage} · ${title}\n\n${progressText(stage, current, total, speed)}`;
    await ctx.api.editMessageText(ctx.chat.id, messageId, body).catch(() => {});
  };
  return {
    update(current, total) {
      queued = [current, total];
      const now = Date.now();
      if (now - lastEdit >= 2500) {
        const args = queued; queued = null;
        void render(args[0], args[1]);
      } else if (!timer) {
        timer = setTimeout(() => {
          timer = null;
          if (queued) { const args = queued; queued = null; void render(args[0], args[1]); }
        }, 2500 - (now - lastEdit));
      }
    },
    finish(current, total) { if (timer) clearTimeout(timer); timer = null; return render(current, total, true); }
  };
}


async function downloadVideo(url, requestHeaders, filePath, onProgress) {
  const timeout = AbortSignal.timeout(30 * 60 * 1000);
  const headers = { ...requestHeaders, accept: "*/*" };
  const probe = await fetch(url, { headers: { ...headers, range: "bytes=0-0" }, signal: timeout });
  const rangeHeader = probe.headers.get("content-range") || "";
  const match = rangeHeader.match(/^bytes\s+0-0\/(\d+)$/i);
  const total = match ? Number(match[1]) : 0;
  const supportsRanges = probe.status === 206 && total > 0;
  const probeType = probe.headers.get("content-type") || "";
  if (probeType && !probeType.includes("video") && !probeType.includes("octet-stream")) {
    await probe.body?.cancel();
    throw new Error("The player URL did not return a video file (" + probeType + ").");
  }
  await probe.body?.cancel();

  const { open } = await import("node:fs/promises");
  const file = await open(filePath, "w");
  let downloaded = 0;
  try {
    if (supportsRanges) {
      const configuredWorkers = Number.parseInt(process.env.DOWNLOAD_WORKERS || "8", 10);
      const workers = Math.max(1, Math.min(Number.isFinite(configuredWorkers) ? configuredWorkers : 8, 12, total));
      const chunkSize = Math.ceil(total / workers);
      const segmentBytes = Array(workers).fill(0);
      await Promise.all(Array.from({ length: workers }, async (_, index) => {
        const start = index * chunkSize;
        const end = Math.min(total - 1, start + chunkSize - 1);
        if (start > end) return;
        let lastError;
        for (let attempt = 1; attempt <= 3; attempt++) {
          segmentBytes[index] = 0;
          try {
            const response = await fetch(url, {
              headers: { ...headers, range: `bytes=${start}-${end}` },
              signal: timeout
            });
            if (response.status !== 206 || !response.body) {
              await response.body?.cancel();
              throw new Error("Range download failed (HTTP " + response.status + ").");
            }
            const actualRange = response.headers.get("content-range") || "";
            if (!actualRange.toLowerCase().startsWith(`bytes ${start}-${end}/`)) {
              await response.body.cancel();
              throw new Error("The server returned an unexpected byte range.");
            }
            let position = start;
            for await (const chunk of Readable.fromWeb(response.body)) {
              let offset = 0;
              while (offset < chunk.length) {
                const result = await file.write(chunk, offset, chunk.length - offset, position + offset);
                if (!result.bytesWritten) throw new Error("Could not write downloaded chunk.");
                offset += result.bytesWritten;
              }
              position += chunk.length;
              segmentBytes[index] = position - start;
              downloaded = segmentBytes.reduce((sum, value) => sum + value, 0);
              onProgress(downloaded, total);
            }
            if (position !== end + 1) throw new Error("A download segment was incomplete.");
            return;
          } catch (error) {
            lastError = error;
            if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 700));
          }
        }
        throw new Error(`Range segment ${index + 1} failed after 3 attempts: ${lastError?.message || "unknown error"}`);
      }));
      if (downloaded !== total) throw new Error("Download size mismatch: expected " + total + " bytes, received " + downloaded + ".");
      return { total, downloaded, ranged: true, workers };
    }

    const response = await fetch(url, { headers, signal: timeout });
    if (!response.ok || !response.body) throw new Error("Video download failed: HTTP " + response.status);
    const type = response.headers.get("content-type") || "";
    if (!type.includes("video") && !type.includes("octet-stream")) {
      await response.body.cancel();
      throw new Error("The player URL did not return a video file (" + type + ").");
    }
    for await (const chunk of Readable.fromWeb(response.body)) {
      let offset = 0;
      while (offset < chunk.length) {
        const result = await file.write(chunk, offset, chunk.length - offset, downloaded + offset);
        if (!result.bytesWritten) throw new Error("Could not write downloaded file.");
        offset += result.bytesWritten;
      }
      downloaded += chunk.length;
      onProgress(downloaded, Number(response.headers.get("content-length")) || 0);
    }
    return { total: downloaded, downloaded, ranged: false };
  } finally {
    await file.close();
  }
}

function formatCaption(info) {
  const parts = ["🎬 " + info.title];
  if (info.models.length) parts.push("👤 " + info.models.join(", "));
  if (info.studio) parts.push("🏷 " + info.studio);
  if (info.categories.length) parts.push("📂 " + info.categories.join(", "));
  if (info.durationText) parts.push("⏱ " + info.durationText);
  if (info.views) parts.push("👁 " + info.views);
  parts.push("🔗 " + info.url);
  return parts.join("\n").slice(0, 1024);
}

async function processVideo(ctx, input, quality, info, messageId) {
  if (busy) return ctx.reply("⏳ Another download/upload is already running. Try again shortly.");
  busy = true;
  const status = messageId ? { message_id: messageId } : await ctx.reply("🔎 Preparing download…");
  let filePath;
  let thumbPath;
  try {
    info ||= await getVideoDetails(input);
    const selectedUrl = quality === "1080p" ? (info.hdUrl || info.videoUrl) : info.videoUrl;
    filePath = path.join(storage, randomUUID() + ".mp4");
    const downloadProgress = createProgressReporter(ctx, status.message_id, info.title, "⬇️ Downloading");
    const downloadResult = await downloadVideo(selectedUrl, info.headers, filePath, (current, total) => downloadProgress.update(current, total));
    await downloadProgress.finish(downloadResult.downloaded, downloadResult.total);
    console.log(`[Download] ${quality} · ${downloadResult.ranged ? `${downloadResult.workers}-range` : "single-stream"} transfer: ${downloadResult.downloaded} bytes`);
    const stat = await import("node:fs/promises").then(fs => fs.stat(filePath));
    if (stat.size < 1024) throw new Error("Downloaded file is unexpectedly small.");

    let duration = info.duration, width = 0, height = 0;
    try {
      const probe = await execFileAsync("ffprobe", ["-v","error","-show_entries","format=duration:stream=width,height","-of","json",filePath]);
      const data = JSON.parse(probe.stdout);
      duration = Math.round(Number(data.format?.duration || duration));
      const stream = data.streams?.find(s => s.width && s.height);
      width = Number(stream?.width || 0);
      height = Number(stream?.height || 0);
    } catch (error) { console.warn("[ffprobe]", error.message); }

    thumbPath = path.join(storage, randomUUID() + ".jpg");
    try {
      await execFileAsync("ffmpeg", ["-y","-ss","2","-i",filePath,"-frames:v","1","-vf","scale=320:-2","-q:v","4",thumbPath]);
    } catch { /* Worker can fall back to the page's preview image. */ }

    const target = destination || String(ctx.chat.id);
    const uploadProgress = createProgressReporter(ctx, status.message_id, info.title, "⬆️ Uploading");
    await sendWorker({
      chatId: target, path: filePath, caption: formatCaption(info),
      duration, width, height, thumbnail: existsSync(thumbPath) ? thumbPath : info.thumbnail
    }, (current, total) => uploadProgress.update(current, total));
    await uploadProgress.finish(stat.size, stat.size);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, "✅ Uploaded successfully\n" + info.title);
  } catch (error) {
    console.error("[WatchPorn]", error);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, "❌ " + String(error.message || error).slice(0, 900)).catch(() => {});
  } finally {
    if (filePath && existsSync(filePath)) unlinkSync(filePath);
    if (thumbPath && existsSync(thumbPath)) unlinkSync(thumbPath);
    busy = false;
  }
}

bot.command("start", async ctx => {
  if (!authorized(ctx)) return;
  await ctx.reply("👋 BEGG · WatchPorn bot\\n\\nSend a WatchPorn video page URL. I'll show available qualities, then download, generate metadata and upload with WZGram.\\n\\nCommands: /start /help");
});
bot.command("help", async ctx => {
  if (!authorized(ctx)) return;
  await ctx.reply("Send a video page URL such as https://watchporn.to/video/ID/slug/. Choose 720p or 1080p from the quality buttons.");
});
bot.callbackQuery(/^quality:(720p|1080p)$/, async ctx => {
  if (!authorized(ctx)) return ctx.answerCallbackQuery({ text: "Not authorized." });
  const key = `${ctx.chat.id}:${ctx.from.id}`;
  const selection = qualitySelections.get(key);
  if (!selection || Date.now() - selection.createdAt > 10 * 60 * 1000) {
    qualitySelections.delete(key);
    await ctx.answerCallbackQuery({ text: "This selection expired. Send the video URL again." });
    return ctx.editMessageText("⌛ Selection expired. Send the video URL again.").catch(() => {});
  }
  const quality = ctx.match[1];
  if (quality === "1080p" && !selection.info.hdUrl) {
    return ctx.answerCallbackQuery({ text: "1080p is not available for this video." });
  }
  qualitySelections.delete(key);
  await ctx.answerCallbackQuery({ text: `Starting ${quality} download…` });
  await ctx.editMessageText(`🔎 Preparing ${quality} download · ${selection.info.title}`).catch(() => {});
  await processVideo(ctx, selection.url, quality, selection.info, ctx.callbackQuery.message.message_id);
});
bot.callbackQuery("quality:cancel", async ctx => {
  if (!authorized(ctx)) return ctx.answerCallbackQuery({ text: "Not authorized." });
  qualitySelections.delete(`${ctx.chat.id}:${ctx.from.id}`);
  await ctx.answerCallbackQuery({ text: "Cancelled." });
  await ctx.editMessageText("❎ Download cancelled.").catch(() => {});
});
bot.on("message:text", async ctx => {
  if (!authorized(ctx)) return;
  const match = ctx.message.text.match(/https?:\\/\\/[^\\s]+/i);
  if (!match) return ctx.reply("Send a WatchPorn video page URL.");
  if (busy) return ctx.reply("⏳ Another download/upload is already running. Try again shortly.");
  let url;
  try { url = normalizeUrl(match[0]); }
  catch (error) { return ctx.reply(error.message); }
  if (!new URL(url).pathname.match(/^\\/video\\/\\d+\\//)) return ctx.reply("Please send a /video/{id}/{slug}/ page URL.");
  try {
    const info = await getVideoDetails(url);
    const key = `${ctx.chat.id}:${ctx.from.id}`;
    qualitySelections.set(key, { url, info, createdAt: Date.now() });
    const keyboard = new InlineKeyboard().text("🎞 720p", "quality:720p");
    if (info.hdUrl) keyboard.text("🔥 1080p", "quality:1080p");
    keyboard.row().text("✖️ Cancel", "quality:cancel");
    const available = info.hdUrl ? "720p and 1080p" : "720p";
    await ctx.reply(`🎬 ${info.title}\\n\\nChoose download quality:\\nAvailable: ${available}`, { reply_markup: keyboard });
  } catch (error) {
    console.error("[WatchPorn]", error);
    await ctx.reply("❌ " + String(error.message || error).slice(0, 900));
  }
});

bot.catch(error => console.error("[Telegram]", error));
console.log("[BEGG WatchPorn] Telegram bot starting…");
bot.start();
process.once("SIGINT", () => { bot.stop(); worker.kill("SIGTERM"); });
process.once("SIGTERM", () => { bot.stop(); worker.kill("SIGTERM"); });
