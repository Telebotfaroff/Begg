import axios from "axios";
import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { spawn } from "node:child_process";
import ffmpegStatic from "ffmpeg-ffprobe-static";

const staticFfmpegPath = typeof ffmpegStatic === "string" ? ffmpegStatic : (ffmpegStatic?.ffmpeg || ffmpegStatic?.path || null);
const staticBinaryDirectory = staticFfmpegPath ? staticFfmpegPath.slice(0, staticFfmpegPath.lastIndexOf("/")) : null;
const FFMPEG_BIN = process.env.FFMPEG_BIN || staticFfmpegPath || "ffmpeg";
const FFPROBE_BIN = process.env.FFPROBE_BIN || (staticBinaryDirectory ? staticBinaryDirectory + "/ffprobe" : "ffprobe");

const safeName = value => String(value || "video").normalize("NFKD").replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 90) || "video";
const abortError = () => Object.assign(new Error("Download cancelled by user."), { name: "AbortError" });
const throwIfAborted = signal => { if (signal?.aborted) throw abortError(); };

const parseBytes = value => {
  const match = String(value).match(/^([\d.]+)\s*(B|KiB|MiB|GiB|TiB)?$/i);
  if (!match) return 0;
  const units = { B: 1, KB: 1000, MB: 1000000, GB: 1000000000, TB: 1000000000000, KiB: 1024, MiB: 1048576, GiB: 1073741824, TiB: 1099511627776 };
  return Number(match[1]) * (units[match[2] || "B"] || 1);
};

function runAria2(url, outputPath, directory, filename, maxBytes, onProgress, video = {}, signal) {
  return new Promise((resolve, reject) => {
    const configuredConnections = Number(video.downloadConnections || process.env.DOWNLOAD_CONNECTIONS || 16);
    const connections = Math.max(1, Math.min(16, Number.isFinite(configuredConnections) ? configuredConnections : 8));
    const args = [
      "--continue=false", "--allow-overwrite=true", "--auto-file-renaming=false",
      "--file-allocation=none", "--max-tries=8", "--retry-wait=1",
      "--connect-timeout=15", "--timeout=45", "--lowest-speed-limit=16K",
      "--max-connection-per-server=" + connections,
      "--split=" + connections, "--min-split-size=1M",
      "--enable-http-keep-alive=true", "--enable-http-pipelining=true",
      "--stream-piece-selector=geom", "--disk-cache=128M", "--optimize-concurrent-downloads=true",
      "--summary-interval=1", "--console-log-level=notice", "--show-console-readout=true",
      "--max-download-limit=0", "--header=User-Agent: Mozilla/5.0",
      ...Object.entries(video.httpHeaders || {}).map(([key, value]) => "--header=" + key + ": " + value),
      "--header=Referer: " + (video.referer || "https://xfeed.com/"), "--dir=" + directory, "--out=" + filename,
      url
    ];
    if (signal?.aborted) return reject(abortError());
    const child = spawn("aria2c", args, { stdio: ["ignore", "pipe", "pipe"] });
    const abort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", abort, { once: true });
    let stderr = "", stdout = "", progressBuffer = "", lastProgressKey = "", lastBytes = 0, lastSpeed = 0;
    const consumeAriaProgress = chunk => {
      // aria2 writes its live console readout to either stream and often uses carriage returns.
      progressBuffer = (progressBuffer + String(chunk).replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")).slice(-12000);
      const matches = [...progressBuffer.matchAll(/(\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB|KiB|MiB|GiB|TiB))\s*\/\s*(\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB|KiB|MiB|GiB|TiB))\s*\(\s*(\d+)%\s*\).*?DL:\s*([\d.]+\s*(?:B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)?)(?:\/s)?(?:.*?ETA:\s*([^\s]+))?/ig)];
      const match = matches.at(-1);
      if (!match) return;
      const current = parseBytes(match[1]), total = parseBytes(match[2]), speed = parseBytes(match[4]);
      const key = current + ":" + total + ":" + speed + ":" + (match[5] || "");
      if (key === lastProgressKey) return;
      lastProgressKey = key;
      lastBytes = current;
      lastSpeed = speed;
      const eta = speed > 0 ? Math.max(0, total - current) / speed : null;
      onProgress({ current, total, speed, eta, unit: "bytes" });
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (stdout.length > 12000) stdout = stdout.slice(-8000);
      consumeAriaProgress(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
      stderr += chunk;
      if (stderr.length > 12000) stderr = stderr.slice(-8000);
      consumeAriaProgress(chunk);
    });
    child.on("error", error => { signal?.removeEventListener("abort", abort); reject(signal?.aborted ? abortError() : error); });
    child.on("close", code => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(abortError());
      if (code === 0) resolve();
      else reject(new Error("aria2c failed (exit " + code + "): " + (stderr || stdout || "aria2c returned no diagnostic output").slice(-1600)));
    });
  });
}

function runFfmpeg(url, outputPath, durationSeconds, onProgress, maxBytes, video = {}, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG_BIN, [
      "-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
      "-headers", "User-Agent: Mozilla/5.0\\r\\nReferer: " + (video.referer || "https://xfeed.com/") + "\\r\\n",
      "-i", url, "-c", "copy", "-bsf:a", "aac_adtstoasc", "-fs", String(maxBytes), outputPath
    ], { stdio: ["ignore", "pipe", "pipe"] });
    if (signal?.aborted) { child.kill("SIGTERM"); return reject(abortError()); }
    const abort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", abort, { once: true });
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
    child.on("error", error => { signal?.removeEventListener("abort", abort); reject(signal?.aborted ? abortError() : error); });
    child.on("close", code => { signal?.removeEventListener("abort", abort); if (signal?.aborted) return reject(abortError()); code === 0 ? resolve() : reject(new Error("ffmpeg failed: " + stderr.slice(-1200))); });
  });
}

async function probeVideo(filePath) {
  return new Promise(resolve => {
    const child = spawn(FFPROBE_BIN, ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", filePath], { stdio: ["ignore", "pipe", "ignore"] });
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

async function downloadAxiosStream(video, outputPath, maxBytes, onProgress, signal) {
  const response = await axios.get(video.directUrl, {
    responseType: "stream",
    timeout: 60000,
    maxContentLength: maxBytes,
    headers: {
      "User-Agent": "Mozilla/5.0",
      Referer: video.referer || "https://xfeed.com/",
      ...(video.httpHeaders || {}),
      "Accept-Encoding": "identity"
    }
  });
  const length = Number(response.headers["content-length"] || 0);
  const contentType = String(response.headers["content-type"] || "").toLowerCase();
  if (video.sourceKey === "justporn") {
    console.info("[BEGG] JustPorn stream response:", JSON.stringify({
      status: response.status,
      contentType: contentType || "unknown",
      contentLength: length || null,
      finalHost: (() => { try { return new URL(response.request?.res?.responseUrl || video.directUrl).host; } catch { return "unknown"; } })()
    }));
    if (response.status !== 200 && response.status !== 206) {
      response.data.destroy();
      throw new Error("JustPorn media endpoint returned HTTP " + response.status + ".");
    }
    if (!/(video\/|application\/octet-stream)/i.test(contentType)) {
      response.data.destroy();
      throw new Error("JustPorn returned " + (contentType || "an unknown content type") + " instead of an MP4. The signed download link may have expired.");
    }
    if (length > 0 && length < 1024 * 1024 && Number(video.durationSeconds) > 30) {
      response.data.destroy();
      throw new Error("JustPorn returned a " + length + "-byte preview/placeholder, not the full video.");
    }
  }
  if (length && length > maxBytes) {
    response.data.destroy();
    throw new Error("Video exceeds MAX_DOWNLOAD_MB.");
  }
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
  await pipeline(response.data, meter, createWriteStream(outputPath), { signal });
}

async function fallbackDownloadVideo(video, directory = process.env.DOWNLOAD_DIR || "/content/begg-storage", onProgress = () => {}, signal) {
  mkdirSync(directory, { recursive: true });
  const filename = safeName(video.title) + "-" + (video.id || randomUUID()) + ".mp4";
  const outputPath = join(directory, filename);
  const maxBytes = Number(process.env.MAX_DOWNLOAD_MB || 1800) * 1024 * 1024;
  try {
    if (video.directUrl) {
      onProgress({ current: 0, total: 0, speed: 0, eta: null, status: "Checking CDN and preparing parallel connections…" });
      let useAria2 = false;
      const requestHeaders = {
        "User-Agent": "Mozilla/5.0",
        Referer: video.referer || "https://xfeed.com/",
        ...(video.httpHeaders || {})
      };
      try {
        const head = await axios.head(video.directUrl, {
          timeout: 20000,
          headers: requestHeaders,
          validateStatus: status => status >= 200 && status < 500,
          signal
        });
        const length = Number(head.headers["content-length"] || 0);
        if (length && length > maxBytes) throw new Error("Video exceeds MAX_DOWNLOAD_MB.");
        if (head.status >= 400) throw new Error("Source returned HTTP " + head.status);
      } catch (error) {
        if (signal?.aborted) throw abortError();
        if (error.message.includes("MAX_DOWNLOAD_MB") || error.message.startsWith("Source returned")) throw error;
        // Some video CDNs reject HEAD even though normal and ranged GET requests work.
      }

      // Do not rely only on Accept-Ranges: many CDNs omit it on HEAD responses.
      // A real one-byte range probe tells us whether aria2 can split this MP4 safely.
      let probe;
      try {
        probe = await axios.get(video.directUrl, {
          responseType: "stream",
          timeout: 20000,
          headers: { ...requestHeaders, Range: "bytes=0-0", "Accept-Encoding": "identity" },
          validateStatus: status => status >= 200 && status < 500,
          signal
        });
        const contentRange = String(probe.headers["content-range"] || "");
        const contentType = String(probe.headers["content-type"] || "").toLowerCase();
        const rangeMatch = contentRange.match(/^bytes\s+0-0\/(\d+)$/i);
        const total = Number(rangeMatch?.[1] || 0);
        if (video.sourceKey === "justporn") {
          console.info("[BEGG] JustPorn range probe:", JSON.stringify({
            status: probe.status,
            contentType: contentType || "unknown",
            contentRange: contentRange || null,
            totalBytes: total || Number(probe.headers["content-length"] || 0) || null
          }));
        }
        if (probe.status === 206 && rangeMatch && total > 0) {
          if (total > maxBytes) throw new Error("Video exceeds MAX_DOWNLOAD_MB.");
          if (video.sourceKey === "justporn" && !/(video\/|octet-stream)/i.test(contentType)) {
            throw new Error("JustPorn download endpoint did not return a video file (" + (contentType || "unknown content type") + ").");
          }
          if (video.sourceKey === "justporn" && Number(video.durationSeconds) > 30 && total < 1024 * 1024) {
            throw new Error("JustPorn returned a preview/placeholder (" + total + " bytes); refusing to download it.");
          }
          useAria2 = true;
        } else if (probe.status >= 400) {
          throw new Error("Source returned HTTP " + probe.status);
        }
      } catch (error) {
        if (signal?.aborted) throw abortError();
        if (error.message.includes("MAX_DOWNLOAD_MB") || error.message.startsWith("Source returned") ||
            (video.sourceKey === "justporn" && error.message.startsWith("JustPorn"))) throw error;
        useAria2 = false;
      } finally {
        probe?.data?.destroy();
      }

      if (useAria2) {
        onProgress({ current: 0, total: 0, speed: 0, eta: null, status: "CDN supports range requests · starting parallel download…" });
        console.info("[BEGG] Direct CDN supports byte ranges; using parallel aria2 connections.");
        try {
          await runAria2(video.directUrl, outputPath, directory, filename, maxBytes, onProgress, video, signal);
        } catch (ariaError) {
          try { unlinkSync(outputPath); } catch {}
          console.warn("[BEGG] aria2 failed; retrying the same MP4 as a single HTTP stream:", ariaError.message);
          try {
            await downloadAxiosStream(video, outputPath, maxBytes, onProgress, signal);
          } catch (httpError) {
            throw new Error("aria2: " + ariaError.message + " | single-stream HTTP: " + httpError.message);
          }
        }
      } else {
        onProgress({ current: 0, total: 0, speed: 0, eta: null, status: "Starting single-stream download · CDN does not support ranges…" });
        console.warn("[BEGG] Direct CDN did not confirm byte-range support; using one HTTP stream. Speed depends on the CDN single-stream response.");
        await downloadAxiosStream(video, outputPath, maxBytes, onProgress, signal);
      }
    } else if (video.hlsUrl) {
      await runFfmpeg(video.hlsUrl, outputPath, video.durationSeconds, onProgress, maxBytes, video, signal);
    } else throw new Error("No direct MP4 or HLS URL was found for this video.");
    throwIfAborted(signal);
    const size = statSync(outputPath).size;
    if (!size) throw new Error("Downloaded file is empty.");
    if (size >= maxBytes) throw new Error("Download reached MAX_DOWNLOAD_MB and may be incomplete.");
    const metadata = await probeVideo(outputPath);
    const expectedDuration = Number(video.durationSeconds) || 0;
    if (!metadata.hasVideo || !metadata.duration) {
      throw new Error("Downloaded response is not a valid video file (no playable video stream).");
    }
    if (size < 100 * 1024 && expectedDuration > 30) {
      throw new Error("JustPorn returned a tiny placeholder response instead of the video.");
    }
    if (expectedDuration > 30 && metadata.duration < expectedDuration * 0.75) {
      throw new Error("Downloaded video is incomplete or playback-limited (" +
        Math.round(metadata.duration) + "s received; expected about " +
        Math.round(expectedDuration) + "s).");
    }
    return { path: outputPath, size, filename, metadata };
  } catch (error) { try { unlinkSync(outputPath); } catch {} throw error; }
}


function runYtDlp(video, outputBase, maxBytes, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const target = video.directUrl || video.hlsUrl || video.webpageUrl || video.url || video.pageUrl;
    if (!target) return reject(new Error("No Xfeed page or media URL is available for yt-dlp."));
    const args = [
      "--no-playlist", "--no-warnings", "--newline", "--progress",
      "--socket-timeout", "30", "--retries", "10", "--fragment-retries", "10",
      "--file-access-retries", "3", "--retry-sleep", "1", "--max-filesize", String(maxBytes),
      "--concurrent-fragments", String(Math.max(1, Math.min(16, Number(process.env.YTDLP_CONCURRENT_FRAGMENTS || 8)))),
      ...(video.referer ? ["--referer", video.referer] : []),
      ...Object.entries(video.httpHeaders || {}).flatMap(([key, value]) => ["--add-header", key + ":" + value]),
      "--remux-video", "mp4", "--merge-output-format", "mp4",
      "--progress-template", "download:%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
      "--print", "after_move:filepath", "-o", outputBase + ".%(ext)s", target
    ];
    if (signal?.aborted) return reject(abortError());
    const ytDlpCommand = process.env.YTDLP_BIN || process.env.PYTHON || "python";
    const ytDlpArgs = process.env.YTDLP_BIN ? args : ["-m", "yt_dlp", ...args];
    const child = spawn(ytDlpCommand, ytDlpArgs, { stdio: ["ignore", "pipe", "pipe"] });
    const abort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", abort, { once: true });
    let stdout = "", stderr = "", stdoutBuffer = "", stderrBuffer = "", lastProgressKey = "";
    const consumeProgress = rawLine => {
      const line = String(rawLine).trim();
      // yt-dlp prefixes custom --progress-template output with "download:".
      // Accept the default [download] prefix too for version compatibility.
      const match = line.match(/^(?:download:|\[download\]\s*)?(\d+)\|(\d+|NA)\|(\d+|NA)\|([\d.]+|NA)\|([\d.]+|NA)$/i);
      if (!match) return;
      const current = Number(match[1]) || 0;
      const exactTotal = match[2] === "NA" ? 0 : Number(match[2]) || 0;
      const estimatedTotal = match[3] === "NA" ? 0 : Number(match[3]) || 0;
      const total = exactTotal || estimatedTotal;
      const speed = match[4] === "NA" ? 0 : Number(match[4]) || 0;
      const eta = match[5] === "NA" ? null : Number(match[5]);
      const key = [current, total, speed, eta].join(":");
      if (key === lastProgressKey) return;
      lastProgressKey = key;
      onProgress({ current, total, totalEstimated: !exactTotal && !!estimatedTotal, speed, eta, unit: "bytes" });
    };
    const consumeChunk = (chunk, stream) => {
      let buffer = stream === "stdout" ? stdoutBuffer : stderrBuffer;
      buffer += chunk.toString();
      const lines = buffer.split(/\r\n|\n|\r/);
      buffer = lines.pop() || "";
      if (stream === "stdout") stdoutBuffer = buffer;
      else stderrBuffer = buffer;
      for (const line of lines) consumeProgress(line);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (stdout.length > 20000) stdout = stdout.slice(-12000);
      consumeChunk(chunk, "stdout");
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
      stderr += chunk;
      if (stderr.length > 12000) stderr = stderr.slice(-8000);
      consumeChunk(chunk, "stderr");
    });
    child.on("error", error => { signal?.removeEventListener("abort", abort); reject(signal?.aborted ? abortError() : error); });
    child.on("close", code => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(abortError());
      if (stdoutBuffer) consumeProgress(stdoutBuffer);
      if (stderrBuffer) consumeProgress(stderrBuffer);
      if (code !== 0) return reject(new Error("yt-dlp failed (exit " + code + "): " + stderr.slice(-1600)));
      const paths = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const filePath = paths.map(line => line.replace(/^\[download\]\s*/, "")).find(line => line.startsWith("/") && !line.includes("|"));
      if (!filePath) return reject(new Error("yt-dlp finished but did not report the downloaded file path."));
      resolve(filePath);
    });
  });
}

export async function downloadVideo(video, directory = process.env.DOWNLOAD_DIR || "/content/begg-storage", onProgress = () => {}, signal) {
  mkdirSync(directory, { recursive: true });
  throwIfAborted(signal);

  // JustPorn's signed MP4 endpoints work best with the direct aria2/HTTP path.
  // Match the known-good Justp branch instead of sending these URLs through yt-dlp.
  if (video.downloadStrategy === "aria2") {
    const sourceName = String(video.sourceKey || "direct").toUpperCase();
    console.log("[BEGG] " + sourceName + " direct download: aria2/HTTP with " +
      Math.max(1, Math.min(16, Number(video.downloadConnections || process.env.DOWNLOAD_CONNECTIONS || 8))) +
      " range connections when supported");
    const candidates = video.sourceKey === "justporn" && Array.isArray(video.downloadCandidates) && video.downloadCandidates.length
      ? video.downloadCandidates
      : [{ url: video.directUrl }];
    const failures = [];
    for (const candidate of candidates) {
      throwIfAborted(signal);
      if (!candidate?.url) continue;
      try {
        const result = await fallbackDownloadVideo({ ...video, directUrl: candidate.url }, directory, onProgress, signal);
        console.info("[BEGG] JustPorn selected media source:", candidate.source || candidate.label || "direct");
        return { ...result, downloader: "aria2/axios" };
      } catch (error) {
        if (signal?.aborted || error.name === "AbortError") throw abortError();
        failures.push((candidate.label || candidate.source || "media link") + ": " + error.message);
        console.warn("[BEGG] " + sourceName + " candidate failed; trying next quality:", error.message);
      }
    }
    throw new Error(failures.length ? failures.join(" | ") : "No usable direct media URL was found.");
  }

  const stem = safeName(video.title) + "-" + (video.id || randomUUID());
  const outputBase = join(directory, stem);
  const maxBytes = Number(process.env.MAX_DOWNLOAD_MB || 1800) * 1024 * 1024;
  let ytError;
  try {
    console.log("[BEGG] yt-dlp primary download:", video.title || video.id || "Xfeed video");
    const filePath = await runYtDlp(video, outputBase, maxBytes, onProgress, signal);
    const size = statSync(filePath).size;
    if (!size) throw new Error("yt-dlp produced an empty file.");
    if (size > maxBytes) { try { unlinkSync(filePath); } catch {} throw new Error("Video exceeds MAX_DOWNLOAD_MB."); }
    const metadata = await probeVideo(filePath);
    return { path: filePath, size, filename: filePath.split("/").pop(), metadata, downloader: "yt-dlp" };
  } catch (error) {
    ytError = error;
    if (signal?.aborted || error.name === "AbortError") throw abortError();
    for (const name of readdirSync(directory)) if (name.startsWith(stem)) { try { unlinkSync(join(directory, name)); } catch {} }
    console.warn("[BEGG] yt-dlp failed; trying Xfeed direct/HLS fallback:", error.message);
    try {
      return await fallbackDownloadVideo(video, directory, onProgress, signal);
    } catch (fallbackError) {
      throw new Error("yt-dlp: " + ytError.message + " | Xfeed fallback: " + fallbackError.message);
    }
  }
}
