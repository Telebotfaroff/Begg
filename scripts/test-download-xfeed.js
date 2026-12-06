import { spawnSync } from "node:child_process";
import { statSync, unlinkSync } from "node:fs";
import { xfeed } from "../src/providers/xfeed.js";

const search = await xfeed.search("lily phillips", 1, 5);
if (!search.videos.length) throw new Error("Xfeed search returned no video cards.");
const details = await xfeed.getVideo(search.videos[0]);
if (!details.hlsUrl) throw new Error("No HLS URL was extracted from the Xfeed video page.");
console.log("[XFEED] Resolved video:", details.title);
console.log("[XFEED] HLS playlist extracted; URL hidden.");

const output = "/tmp/xfeed-download-smoke.mp4";
try { unlinkSync(output); } catch {}
const headers = "User-Agent: Mozilla/5.0\\r\\nReferer: https://xfeed.com/\\r\\n";
const result = spawnSync("ffmpeg", [
  "-y", "-hide_banner", "-loglevel", "error",
  "-headers", headers, "-i", details.hlsUrl,
  "-t", "12", "-c", "copy", "-movflags", "+faststart",
  "-bsf:a", "aac_adtstoasc", output
], { encoding: "utf8", timeout: 120000 });
if (result.status !== 0) {
  const safe = String(result.stderr || result.error?.message || "ffmpeg failed").replace(/https?:\\/\\/\\S+/g, "<redacted-url>");
  throw new Error("Xfeed HLS download failed: " + safe.slice(-2500));
}
const size = statSync(output).size;
if (size < 50 * 1024) throw new Error("Xfeed produced a tiny/empty MP4 sample: " + size + " bytes.");
const probe = spawnSync("ffprobe", [
  "-v", "error", "-show_entries", "format=duration,size:stream=codec_type,width,height",
  "-of", "json", output
], { encoding: "utf8", timeout: 30000 });
if (probe.status !== 0) throw new Error("ffprobe could not validate the downloaded Xfeed sample.");
const metadata = JSON.parse(probe.stdout);
const video = (metadata.streams || []).find(item => item.codec_type === "video");
const duration = Number(metadata.format?.duration || 0);
if (!video || duration < 1) throw new Error("Xfeed MP4 sample has no valid video stream/duration.");
console.log("[XFEED_DOWNLOAD_RESULT]", JSON.stringify({
  status: "PASS", sampleSeconds: duration, sizeBytes: size,
  width: video.width, height: video.height, format: "MP4"
}, null, 2));
