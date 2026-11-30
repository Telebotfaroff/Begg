import "dotenv/config";
import { Bot } from "grammy";
import axios from "axios";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createWriteStream, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  getEpisodeDetails,
  getDownloadDetails
} from "./providers/watchhentai.js";

const execFileAsync = promisify(execFile);
const token = process.env.BOT_TOKEN;
if (!token) throw new Error("BOT_TOKEN is required");
for (const key of ["API_ID", "API_HASH"]) {
  if (!process.env[key]) throw new Error(`${key} is required for WZGram MTProto uploads`);
}

const storage = path.resolve(process.env.STORAGE_DIR || "./storage");
mkdirSync(storage, { recursive: true });
const bot = new Bot(token);
const allowed = new Set((process.env.ALLOWED_USER_IDS || "").split(",").map(x => x.trim()).filter(Boolean));
const activeChats = new Set();
const worker = spawn(process.env.PYTHON || "python", ["-u", "worker/wzgram_uploader.py"], {
  env: { ...process.env, WZGRAM_SESSION_NAME: process.env.WZGRAM_SESSION_NAME || "watchhentai_bot" },
  stdio: ["pipe", "pipe", "inherit"]
});
let workerReadyResolve;
const workerReady = new Promise((resolve, reject) => {
  workerReadyResolve = resolve;
  worker.once("error", reject);
  worker.once("exit", code => reject(new Error(`WZGram worker exited (${code}) before ready`)));
});
let pending = new Map();
let stdoutBuffer = "";
worker.stdout.setEncoding("utf8");
worker.stdout.on("data", chunk => {
  stdoutBuffer += chunk;
  const lines = stdoutBuffer.split("\n");
  stdoutBuffer = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { console.log("[WZGram]", line); continue; }
    if (event.event === "ready") workerReadyResolve();
    const task = pending.get(String(event.job_id || ""));
    if (task) task.handle(event).catch(err => console.error("Telegram progress update failed:", err.message));
    if (event.event === "fatal") console.error("[WZGram fatal]", event.error);
  }
});
worker.on("exit", code => console.error("[WZGram] worker exited:", code));

async function probeVideo(file) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=width,height:format=duration",
    "-of", "json", file
  ]);
  const data = JSON.parse(stdout);
  const stream = data.streams?.[0] || {};
  return {
    duration: Math.max(1, Math.round(Number(data.format?.duration) || 0)),
    width: Number(stream.width) || 0,
    height: Number(stream.height) || 0
  };
}

async function makeThumbnail(video, output) {
  await execFileAsync("ffmpeg", [
    "-y", "-ss", "00:00:03", "-i", video, "-frames:v", "1",
    "-vf", "scale='min(320,iw)':-2", "-q:v", "4", output
  ]);
  return output;
}

async function downloadEpisode(episodeUrl, output) {
  const episode = await getEpisodeDetails(episodeUrl);
  if (!episode.downloadPage) throw new Error("Episode page has no Download button URL.");
  const download = await getDownloadDetails(episode.downloadPage);
  if (!download.downloadUrl) throw new Error("Could not resolve the direct download URL.");
  const response = await axios.get(download.downloadUrl, {
    responseType: "stream",
    timeout: 180000,
    maxRedirects: 8,
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      "Referer": episode.downloadPage,
      "Accept": "*/*"
    }
  });
  await pipeline(response.data, createWriteStream(output));
  if (!existsSync(output)) throw new Error("Download did not create a file.");
  return { episode, download };
}

async function uploadToTelegram(ctx, file, metadata, thumbnail, caption) {
  await workerReady;
  const jobId = randomUUID();
  const progressMessage = await ctx.reply("⬆️ Preparing Telegram upload…");
  let lastEdit = 0;
  let resolveUpload;
  const uploadDone = new Promise(resolve => { resolveUpload = resolve; });
  const task = {
    handle: async event => {
      if (event.event === "progress") {
        const now = Date.now();
        if (now - lastEdit < 3000 && event.current < event.total) return;
        lastEdit = now;
        const percent = event.total ? Math.floor(event.current * 100 / event.total) : 0;
        const mb = n => (n / 1024 / 1024).toFixed(1);
        await ctx.api.editMessageText(ctx.chat.id, progressMessage.message_id,
          `⬆️ Uploading… ${percent}%\n${mb(event.current)} / ${mb(event.total)} MiB`).catch(() => {});
      } else if (event.event === "success") {
        pending.delete(jobId);
        resolveUpload();
        await ctx.api.editMessageText(ctx.chat.id, progressMessage.message_id, "✅ Uploaded to Telegram.");
      } else if (event.event === "failure") {
        pending.delete(jobId);
        resolveUpload();
        await ctx.api.editMessageText(ctx.chat.id, progressMessage.message_id, `❌ Upload failed: ${event.error}`);
      }
    }
  };
  pending.set(jobId, task);
  worker.stdin.write(JSON.stringify({
    jobId, chatId: process.env.DESTINATION_CHAT_ID || ctx.chat.id,
    path: file, caption, duration: metadata.duration,
    width: metadata.width, height: metadata.height, thumbnail
  }) + "\n");
  return uploadDone;
}

bot.command("start", ctx => ctx.reply(
  "👋 WatchHentai bot is ready.\nSend me an episode URL from watchhentai.net/videos/ and I’ll download it and upload it to Telegram."
));
bot.command("help", ctx => ctx.reply(
  "Send a WatchHentai episode URL (/videos/…).\nThe bot resolves its Download button, downloads the MP4, reads metadata with ffprobe, creates a thumbnail, and uploads with WZGram."
));

bot.on("message:text", async ctx => {
  const userId = String(ctx.from.id);
  if (allowed.size && !allowed.has(userId)) return ctx.reply("⛔ You are not authorized to use this bot.");
  const match = ctx.message.text.match(/https?:\/\/watchhentai\.net\/videos\/[^\s]+/i);
  if (!match) return ctx.reply("Send a WatchHentai episode URL, for example: https://watchhentai.net/videos/…");
  if (activeChats.size) return ctx.reply("⏳ Another upload is already running. Please wait for it to finish.");
  activeChats.add(ctx.chat.id);
  const id = randomUUID();
  const file = path.join(storage, `${id}.mp4`);
  const thumb = path.join(storage, `${id}.jpg`);
  let status;
  try {
    status = await ctx.reply("⬇️ Resolving episode and downloading…");
    const { episode } = await downloadEpisode(match[0], file);
    const metadata = await probeVideo(file);
    await makeThumbnail(file, thumb);
    const caption = [episode.title, episode.series?.title].filter(Boolean).join(" • ") || episode.url;
    await ctx.api.editMessageText(ctx.chat.id, status.message_id,
      `✅ Downloaded\n⏱ ${metadata.duration}s • ${metadata.width}×${metadata.height}\n⬆️ Sending to Telegram…`).catch(() => {});
    await uploadToTelegram(ctx, file, metadata, thumb, caption);
  } catch (error) {
    console.error(error);
    if (status) await ctx.api.editMessageText(ctx.chat.id, status.message_id, `❌ ${error.message}`).catch(() => {});
    else await ctx.reply(`❌ ${error.message}`);
  } finally {
    activeChats.delete(ctx.chat.id);
    setTimeout(() => {
      for (const f of [file, thumb]) try { if (existsSync(f)) unlinkSync(f); } catch {}
    }, 10 * 60 * 1000);
  }
});

bot.catch(err => console.error("[Telegram]", err));
await workerReady;
console.log("[WatchHentai] WZGram ready; starting Telegram long polling.");
await bot.start();
