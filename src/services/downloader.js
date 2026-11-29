import axios from "axios";
import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { spawn } from "node:child_process";

const safeName = value => String(value || "video").normalize("NFKD").replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 90) || "video";
const parseBytes = value => {
  const match = String(value).match(/^([\d.]+)\s*(B|KiB|MiB|GiB|TiB)?$/i);
  if (!match) return 0;
  const units = { B: 1, KiB: 1024, MiB: 1048576, GiB: 1073741824, TiB: 1099511627776 };
  return Number(match[1]) * (units[match[2] || "B"] || 1);
};

function runAria2(url, outputPath, directory, filename, maxBytes, onProgress, referer = "https://www.justporn.com/") {
  return new Promise((resolve, reject) => {
    const args = [
      "--continue=false", "--allow-overwrite=true", "--auto-file-renaming=false",
      "--file-allocation=none", "--max-tries=5", "--retry-wait=2",
      "--connect-timeout=20", "--timeout=60", "--lowest-speed-limit=32K",
      "--max-connection-per-server=" + (process.env.DOWNLOAD_CONNECTIONS || "8"),
      "--split=" + (process.env.DOWNLOAD_CONNECTIONS || "8"), "--min-split-size=1M",
      "--summary-interval=1", "--console-log-level=notice", "--show-console-readout=true",
      "--max-download-limit=0", "--header=User-Agent: Mozilla/5.0",
      "--header=Referer: " + referer, "--dir=" + directory, "--out=" + filename,
      url
    ];
    const child = spawn("aria2c", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "", lastBytes = 0, lastAt = Date.now(), lastSpeed = 0;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
      stderr += chunk;
      if (stderr.length > 12000) stderr = stderr.slice(-8000);
      // aria2 emits progress using carriage returns as well as newlines.
      // Parse each rendered line separately; stderr chunks are not guaranteed
      // to align with one complete progress update.
      const lines = chunk.toString().split(/[\r\n]+/).filter(Boolean);
      for (const line of lines) {
        const match = line.match(/(\d+(?:\.\d+)?\s*(?:B|KiB|MiB|GiB|TiB))\/(\d+(?:\.\d+)?\s*(?:B|KiB|MiB|GiB|TiB))\s*\((\d+)%\).*?DL:\s*([\d.]+\s*(?:B|KiB|MiB|GiB|TiB)?)\s*ETA:\s*([^\]\s]+)/i);
        if (!match) continue;
        const current = parseBytes(match[1]), total = parseBytes(match[2]), speed = parseBytes(match[4]);
        const now = Date.now();
        lastBytes = current; lastAt = now; lastSpeed = speed;
        const eta = speed > 0 ? Math.max(0, total - current) / speed : null;
        onProgress({ current, total, speed, eta, unit: "bytes" });
      }
      if (lastBytes && Date.now() - lastAt > 1000) {
        onProgress({ current: lastBytes, total: 0, speed: lastSpeed, eta: null, unit: "bytes" });
      }
    });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error("aria2c failed (exit " + code + "): " + stderr.slice(-1000)));
    });
  });
}

function runFfmpeg(url, outputPath, durationSeconds, onProgress, maxBytes) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
      "-headers", "User-Agent: Mozilla/5.0\\r\\nReferer: https://www.justporn.com/\\r\\n",
      "-i", url, "-c", "copy", "-bsf:a", "aac_adtstoasc", "-fs", String(maxBytes), outputPath
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "", buffer = "", currentBytes = 0, lastBytes = 0, lastAt = Date.now();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      buffer += chunk;
      const lines = buffer.split("\n"); buffer = lines.pop() || "";
      for (const line of lines) {
        const [key, value] = line.split("=");
        if (key === "total_size") currentBytes = Number(value) || currentBytes;
        if (key === "out_time_ms") {
          const currentTime = Math.floor(Number(value) / 1000000);
          const now = Date.now(), speed = (currentBytes - lastBytes) / Math.max(0.25, (now - lastAt) / 1000);
          const elapsed = Math.max(0.25, (now - lastAt) / 1000);
          const estimatedTotal = durationSeconds > 0 && currentTime > 0 ? currentBytes * durationSeconds / currentTime : 0;
          const eta = speed > 0 && estimatedTotal > currentBytes ? (estimatedTotal - currentBytes) / speed : null;
          onProgress({ current: currentBytes, total: estimatedTotal, totalEstimated: estimatedTotal > 0, speed, eta, currentTime, totalTime: durationSeconds, unit: "bytes" });
          lastBytes = currentBytes; lastAt = now;
        }
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error("ffmpeg failed: " + stderr.slice(-1200))));
  });
}

async function probeVideo(filePath) {
  return new Promise(resolve => {
    const child = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", filePath], { stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk.toString(); });
    child.on("error", () => resolve({}));
    child.on("close", code => {
      if (code !== 0) return resolve({});
      try {
        const data = JSON.parse(output), stream = (data.streams || []).find(item => item.codec_type === "video") || {};
        resolve({ duration: Number(data.format?.duration) || 0, width: Number(stream.width) || undefined, height: Number(stream.height) || undefined });
      } catch { resolve({}); }
    });
  });
}

async function fallbackDownloadVideo(video, directory = process.env.DOWNLOAD_DIR || "/content/begg-storage", onProgress = () => {}) {
  mkdirSync(directory, { recursive: true });
  const filename = safeName(video.title) + "-" + (video.id || randomUUID()) + ".mp4";
  const outputPath = join(directory, filename);
  const maxBytes = Number(process.env.MAX_DOWNLOAD_MB || 1800) * 1024 * 1024;
  try {
    if (video.directUrl) {
      let useAria2 = true;
      onProgress({ stage: "checking-range" });
      console.log("[BEGG] Checking JustPorn media server byte-range support…");
      try {
        const head = await axios.head(video.directUrl, { timeout: 10000, headers: { "User-Agent": "Mozilla/5.0", Referer: video.referer || "https://www.justporn.com/" }, validateStatus: status => status >= 200 && status < 500 });
        const length = Number(head.headers["content-length"] || 0);
        let ranges = String(head.headers["accept-ranges"] || "").toLowerCase().includes("bytes");
        if (length && length > maxBytes) throw new Error("Video exceeds MAX_DOWNLOAD_MB.");
        if (head.status >= 400) throw new Error("Source returned HTTP " + head.status);
        // Some CDNs omit Accept-Ranges even though byte ranges work. Verify with
        // a one-byte request before giving up on parallel downloading.
        if (!ranges) {
          try {
            const probe = await axios.get(video.directUrl, {
              responseType: "stream", timeout: 8000,
              headers: { "User-Agent": "Mozilla/5.0", Referer: video.referer || "https://www.justporn.com/", Range: "bytes=0-0" },
              validateStatus: status => status >= 200 && status < 500
            });
            ranges = probe.status === 206;
            probe.data.destroy();
          } catch {}
        }
        if (!ranges) useAria2 = false;
      } catch (error) {
        if (error.message.includes("MAX_DOWNLOAD_MB") || error.message.startsWith("Source returned")) throw error;
        useAria2 = false;
      }
      if (useAria2) {
        console.log("[BEGG] Byte ranges supported; starting aria2 with", process.env.DOWNLOAD_CONNECTIONS || "8", "connections.");
        onProgress({ stage: "starting-aria2" });
        await runAria2(video.directUrl, outputPath, directory, filename, maxBytes, onProgress, video.referer || "https://www.justporn.com/");
      } else {
        console.log("[BEGG] Byte ranges unavailable; using single HTTP stream.");
        onProgress({ stage: "single-stream" });
        const response = await axios.get(video.directUrl, { responseType: "stream", timeout: 60000, maxContentLength: maxBytes, headers: { "User-Agent": "Mozilla/5.0", Referer: video.referer || "https://www.justporn.com/" } });
        const length = Number(response.headers["content-length"] || 0);
        if (length && length > maxBytes) { response.data.destroy(); throw new Error("Video exceeds MAX_DOWNLOAD_MB."); }
        let received = 0, lastUpdate = 0, lastBytes = 0, lastAt = Date.now();
        const meter = new Transform({ transform(chunk, encoding, callback) {
          received += chunk.length;
          if (received > maxBytes) return callback(new Error("Download exceeded MAX_DOWNLOAD_MB."));
          const now = Date.now();
          if (now - lastUpdate > 1000) {
            const speed = (received - lastBytes) / Math.max(0.25, (now - lastAt) / 1000);
            onProgress({ current: received, total: length, speed, eta: length && speed > 0 ? (length - received) / speed : null, unit: "bytes" });
            lastUpdate = now; lastBytes = received; lastAt = now;
          }
          callback(null, chunk);
        }});
        await pipeline(response.data, meter, createWriteStream(outputPath));
      }
    } else if (video.hlsUrl) {
      await runFfmpeg(video.hlsUrl, outputPath, video.durationSeconds, onProgress, maxBytes);
    } else throw new Error("No direct MP4 or HLS URL was found for this video.");
    const size = statSync(outputPath).size;
    if (!size) throw new Error("Downloaded file is empty.");
    if (size >= maxBytes) throw new Error("Download reached MAX_DOWNLOAD_MB and may be incomplete.");
    const metadata = await probeVideo(outputPath);
    return { path: outputPath, size, filename, metadata };
  } catch (error) { try { unlinkSync(outputPath); } catch {} throw error; }
}


function runYtDlp(video, outputBase, maxBytes, onProgress) {
  return new Promise((resolve, reject) => {
    const target = video.directUrl || video.hlsUrl || video.webpageUrl || video.url || video.pageUrl;
    if (!target) return reject(new Error("No Xfeed page or media URL is available for yt-dlp."));
    const args = [
      "--no-playlist", "--no-warnings", "--newline", "--progress",
      "--socket-timeout", "30", "--retries", "10", "--fragment-retries", "10",
      "--file-access-retries", "3", "--retry-sleep", "1", "--max-filesize", String(maxBytes),
      "--concurrent-fragments", String(Math.max(1, Math.min(16, Number(process.env.YTDLP_CONCURRENT_FRAGMENTS || 8)))),
      "--remux-video", "mp4", "--merge-output-format", "mp4",
      "--progress-template", "download:%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
      "--print", "after_move:filepath", "-o", outputBase + ".%(ext)s", target
    ];
    const child = spawn(process.env.YTDLP_BIN || "yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (stdout.length > 20000) stdout = stdout.slice(-12000);
      buffer += chunk;
      const lines = buffer.split("\n"); buffer = lines.pop() || "";
      for (const line of lines) {
        const match = line.trim().match(/^(?:\[download\]\s*)?(\d+)\|(\d+|NA)\|(\d+|NA)\|([\d.]+|NA)\|([\d.]+|NA)$/);
        if (!match) continue;
        const current = Number(match[1]) || 0;
        const exactTotal = match[2] === "NA" ? 0 : Number(match[2]) || 0;
        const estimatedTotal = match[3] === "NA" ? 0 : Number(match[3]) || 0;
        const total = exactTotal || estimatedTotal;
        const speed = match[4] === "NA" ? 0 : Number(match[4]) || 0;
        const eta = match[5] === "NA" ? null : Number(match[5]);
        onProgress({ current, total, totalEstimated: !exactTotal && !!estimatedTotal, speed, eta, unit: "bytes" });
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr += chunk; if (stderr.length > 12000) stderr = stderr.slice(-8000); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error("yt-dlp failed (exit " + code + "): " + stderr.slice(-1600)));
      const paths = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const filePath = paths.map(line => line.replace(/^\[download\]\s*/, "")).find(line => line.startsWith("/") && !line.includes("|"));
      if (!filePath) return reject(new Error("yt-dlp finished but did not report the downloaded file path."));
      resolve(filePath);
    });
  });
}

export async function downloadVideo(video, directory = process.env.DOWNLOAD_DIR || "/content/begg-storage", onProgress = () => {}) {
  mkdirSync(directory, { recursive: true });
  const stem = safeName(video.title) + "-" + (video.id || randomUUID());
  const outputBase = join(directory, stem);
  const maxBytes = Number(process.env.MAX_DOWNLOAD_MB || 1800) * 1024 * 1024;
  let ytError;
  // JustPorn exposes signed, progressive MP4 URLs. Prefer aria2's ranged,
  // multi-connection downloader instead of yt-dlp's single HTTP stream.
  if (video.downloadStrategy === "aria2" && video.directUrl) {
    console.log("[BEGG] JustPorn direct MP4: probing range support; aria2 connections =", process.env.DOWNLOAD_CONNECTIONS || "16");
    const result = await fallbackDownloadVideo(video, directory, onProgress);
    return { ...result, downloader: "aria2" };
  }
  try {
    console.log("[BEGG] yt-dlp primary download:", video.title || video.id || "Xfeed video");
    const filePath = await runYtDlp(video, outputBase, maxBytes, onProgress);
    const size = statSync(filePath).size;
    if (!size) throw new Error("yt-dlp produced an empty file.");
    if (size > maxBytes) { try { unlinkSync(filePath); } catch {} throw new Error("Video exceeds MAX_DOWNLOAD_MB."); }
    const metadata = await probeVideo(filePath);
    return { path: filePath, size, filename: filePath.split("/").pop(), metadata, downloader: "yt-dlp" };
  } catch (error) {
    ytError = error;
    for (const name of readdirSync(directory)) if (name.startsWith(stem)) { try { unlinkSync(join(directory, name)); } catch {} }
    console.warn("[BEGG] yt-dlp failed; trying direct/HLS fallback:", error.message);
    try {
      return await fallbackDownloadVideo(video, directory, onProgress);
    } catch (fallbackError) {
      throw new Error("yt-dlp: " + ytError.message + " | direct/HLS fallback: " + fallbackError.message);
    }
  }
}
