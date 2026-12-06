import axios from "axios";
import { createWriteStream, mkdirSync, statSync, unlinkSync } from "node:fs";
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

function formatProgressBytes(bytes) {
  const value = Number(bytes) || 0;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = value, index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index++; }
  return size.toFixed(index === 0 ? 0 : 2) + " " + units[index];
}

function formatProgressEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "unknown";
  const value = Math.ceil(seconds), hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60), secs = value % 60;
  return hours ? hours + "h " + minutes + "m" : minutes ? minutes + "m " + secs + "s" : secs + "s";
}

function runAria2(url, outputPath, directory, filename, maxBytes, onProgress, referer = "https://www.justporn.com/") {
  return new Promise((resolve, reject) => {
    const connections = process.env.DOWNLOAD_CONNECTIONS || "8";
    const args = [
      "--continue=false", "--allow-overwrite=true", "--auto-file-renaming=false",
      "--file-allocation=none", "--max-tries=5", "--retry-wait=2",
      "--connect-timeout=20", "--timeout=60", "--lowest-speed-limit=32K",
      "--max-connection-per-server=" + connections,
      "--split=" + connections, "--min-split-size=1M",
      "--summary-interval=1", "--console-log-level=notice", "--show-console-readout=true",
      "--max-download-limit=0", "--header=User-Agent: Mozilla/5.0",
      "--header=Referer: " + referer, "--dir=" + directory, "--out=" + filename,
      url
    ];
    // aria2 can write its live console readout to stdout or stderr depending
    // on the build/runtime. Capture both; never discard stdout.
    const child = spawn("aria2c", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "", lastLogAt = 0, lastProgress = null;
    const buffers = { stdout: "", stderr: "" };

    const consume = (stream, chunk) => {
      buffers[stream] += chunk.toString();
      const lines = buffers[stream].split(/[\r\n]+/);
      buffers[stream] = lines.pop() || "";
      for (let line of lines) {
        line = line.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "").trim();
        if (!line) continue;
        // Standard aria2 readout: 12MiB/100MiB(12%) CN:8 DL:1.2MiB ETA:7s
        const match = line.match(/(\d+(?:\.\d+)?\s*(?:B|KiB|MiB|GiB|TiB))\s*\/\s*(\d+(?:\.\d+)?\s*(?:B|KiB|MiB|GiB|TiB))\s*\((\d+)%\).*?\bDL:\s*([\d.]+\s*(?:B|KiB|MiB|GiB|TiB)?)(?:\s+ETA:\s*([^\]\s]+))?/i);
        if (!match) continue;
        const current = parseBytes(match[1]), total = parseBytes(match[2]), speed = parseBytes(match[4]);
        if (!total) continue;
        const eta = speed > 0 ? Math.max(0, total - current) / speed : null;
        lastProgress = { current, total, speed, eta, percent: Number(match[3]), unit: "bytes" };
        onProgress(lastProgress);
        const now = Date.now();
        if (now - lastLogAt >= 2000) {
          console.log("[BEGG] Download:", match[3] + "%",
            "|", formatProgressBytes(current) + " / " + formatProgressBytes(total),
            "|", formatProgressBytes(speed) + "/s",
            "| ETA:", formatProgressEta(eta));
          lastLogAt = now;
        }
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => consume("stdout", chunk));
    child.stderr.on("data", chunk => {
      stderr += chunk;
      if (stderr.length > 12000) stderr = stderr.slice(-8000);
      consume("stderr", chunk);
    });
    child.on("error", reject);
    child.on("close", code => {
      for (const stream of ["stdout", "stderr"]) {
        const tail = buffers[stream].trim();
        if (tail) consume(stream, "\n");
      }
      if (code === 0) {
        if (lastProgress) console.log("[BEGG] Download process finished; validating downloaded file…");
        resolve();
      } else reject(new Error("aria2c failed (exit " + code + "): " + stderr.slice(-1000)));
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
        resolve({ duration: Number(data.format?.duration) || 0, hasVideo: !!stream.width || !!stream.height, width: Number(stream.width) || undefined, height: Number(stream.height) || undefined });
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
    const expectedDuration = Number(video.durationSeconds) || 0;
    if (!metadata.hasVideo || !metadata.duration) throw new Error("Downloaded response is not a valid video file (no playable video stream).");
    if (size < 100 * 1024 && expectedDuration > 30) throw new Error("JustPorn returned a tiny placeholder response instead of the video.");
    if (expectedDuration > 30 && metadata.duration < expectedDuration * 0.75) {
      throw new Error("Downloaded video is incomplete or playback-limited (" + Math.round(metadata.duration) +
        "s received; expected about " + Math.round(expectedDuration) + "s).");
    }
    return { path: outputPath, size, filename, metadata };
  } catch (error) { try { unlinkSync(outputPath); } catch {} throw error; }
}



export async function downloadVideo(video, directory = process.env.DOWNLOAD_DIR || "/content/begg-storage", onProgress = () => {}) {
  const result = await fallbackDownloadVideo(video, directory, onProgress);
  return { ...result, downloader: video.directUrl ? "aria2/axios" : "ffmpeg" };
}
