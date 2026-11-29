import axios from "axios";
import { createWriteStream, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";

const safeName = value => String(value || "video").normalize("NFKD").replace(/[^\\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 90) || "video";

function runFfmpeg(url, outputPath) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-headers", "User-Agent: Mozilla/5.0\\r\\nReferer: https://xfeed.com/\\r\\n", "-i", url, "-c", "copy", "-bsf:a", "aac_adtstoasc", outputPath], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error("ffmpeg failed: " + stderr.slice(-1200))));
  });
}

export async function downloadVideo(video, directory = process.env.DOWNLOAD_DIR || "/content/begg-storage") {
  mkdirSync(directory, { recursive: true });
  const filename = safeName(video.title) + "-" + (video.id || randomUUID()) + ".mp4";
  const outputPath = join(directory, filename);
  const maxBytes = Number(process.env.MAX_DOWNLOAD_MB || 1800) * 1024 * 1024;
  if (video.directUrl) {
    const response = await axios.get(video.directUrl, {
      responseType: "stream", timeout: 60000, maxContentLength: maxBytes,
      headers: { "User-Agent": "Mozilla/5.0", Referer: "https://xfeed.com/" }
    });
    const length = Number(response.headers["content-length"] || 0);
    if (length && length > maxBytes) { response.data.destroy(); throw new Error("Video exceeds MAX_DOWNLOAD_MB."); }
    await pipeline(response.data, createWriteStream(outputPath));
  } else if (video.hlsUrl) {
    await runFfmpeg(video.hlsUrl, outputPath);
  } else {
    throw new Error("No direct MP4 or HLS URL was found for this video.");
  }
  const size = statSync(outputPath).size;
  if (!size) throw new Error("Downloaded file is empty.");
  if (size > maxBytes) throw new Error("Downloaded file exceeds MAX_DOWNLOAD_MB.");
  return { path: outputPath, size, filename };
}
