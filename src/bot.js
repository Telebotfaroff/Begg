import "dotenv/config";
import { Bot } from "grammy";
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

function sendWorker(payload) {
  return new Promise((resolve, reject) => {
    const jobId = randomUUID();
    const timeout = setTimeout(() => {
      pending.delete(jobId);
      reject(new Error("Telegram upload timed out."));
    }, 6 * 60 * 60 * 1000);
    pending.set(jobId, {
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
      if (event.event === "success" || event.event === "failure") {
        const item = pending.get(String(event.job_id));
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

async function processVideo(ctx, input) {
  if (busy) return ctx.reply("⏳ Another download/upload is already running. Try again shortly.");
  busy = true;
  const status = await ctx.reply("🔎 Inspecting WatchPorn video page…");
  let filePath;
  let thumbPath;
  try {
    const info = await getVideoDetails(input);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, "⬇️ Downloading: " + info.title);
    const selectedUrl = info.hdUrl || info.videoUrl;
    const response = await fetch(selectedUrl, {
      headers: { ...info.headers, "accept": "*/*" },
      signal: AbortSignal.timeout(30 * 60 * 1000)
    });
    if (!response.ok || !response.body) throw new Error("Video download failed: HTTP " + response.status);
    const type = response.headers.get("content-type") || "";
    if (!type.includes("video") && !type.includes("octet-stream")) {
      throw new Error("The player URL did not return a video file (" + type + ").");
    }
    filePath = path.join(storage, randomUUID() + ".mp4");
    await pipeline(Readable.fromWeb(response.body), createWriteStream(filePath));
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

    await ctx.api.editMessageText(ctx.chat.id, status.message_id, "⬆️ Uploading to Telegram: " + info.title);
    const target = destination || String(ctx.chat.id);
    await sendWorker({
      chatId: target, path: filePath, caption: formatCaption(info),
      duration, width, height, thumbnail: existsSync(thumbPath) ? thumbPath : info.thumbnail
    });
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
  await ctx.reply("👋 BEGG · WatchPorn bot\n\nSend a WatchPorn video page URL and I'll fetch the MP4, generate its thumbnail and metadata, then upload it with WZGram.\n\nCommands: /start /help");
});
bot.command("help", async ctx => {
  if (!authorized(ctx)) return;
  await ctx.reply("Send a video page URL such as https://watchporn.to/video/ID/slug/.");
});
bot.on("message:text", async ctx => {
  if (!authorized(ctx)) return;
  const match = ctx.message.text.match(/https?:\/\/[^\s]+/i);
  if (!match) return ctx.reply("Send a WatchPorn video page URL.");
  let url;
  try { url = normalizeUrl(match[0]); }
  catch (error) { return ctx.reply(error.message); }
  if (!new URL(url).pathname.match(/^\/video\/\d+\//)) return ctx.reply("Please send a /video/{id}/{slug}/ page URL.");
  await processVideo(ctx, url);
});

bot.catch(error => console.error("[Telegram]", error));
console.log("[BEGG WatchPorn] Telegram bot starting…");
bot.start();
process.once("SIGINT", () => { bot.stop(); worker.kill("SIGTERM"); });
process.once("SIGTERM", () => { bot.stop(); worker.kill("SIGTERM"); });
