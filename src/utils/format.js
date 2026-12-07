export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "Unknown";
  if (value < 1024) return Math.round(value) + " B";
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let scaled = value, index = -1;
  do { scaled /= 1024; index++; } while (scaled >= 1024 && index < units.length - 1);
  return scaled.toFixed(scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2) + " " + units[index];
}

export function formatDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return "Calculating…";
  const total = Math.ceil(value);
  if (total < 60) return total + "s";
  if (total < 3600) return Math.floor(total / 60) + "m " + (total % 60) + "s";
  return Math.floor(total / 3600) + "h " + Math.floor((total % 3600) / 60) + "m";
}

export function progressBar(current, total, width = 16) {
  const ratio = total > 0 ? Math.max(0, Math.min(1, current / total)) : 0;
  const filled = Math.round(ratio * width);
  return "▰".repeat(filled) + "▱".repeat(width - filled);
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

export function buildVideoCaption(details = {}, file = {}) {
  const title = String(details.title || file.filename || "Untitled video").replace(/\\s+/g, " ").trim();
  const source = String(details.sourceKey || "").replace(/^./, value => value.toUpperCase());
  const duration = details.duration || (details.durationSeconds ? formatDuration(details.durationSeconds) : "");
  const width = Number(details.width || file.metadata?.width || 0);
  const height = Number(details.height || file.metadata?.height || 0);
  const quality = details.quality || (width && height ? width + "×" + height : "");
  const lines = [
    "🎬 " + title,
    "",
    "📦 " + formatBytes(file.size || 0),
    duration ? "⏱ " + duration : "",
    quality ? "🎞 " + quality : "",
    source ? "🌐 " + source : "",
    "",
    "⚡ Uploaded with BEGG"
  ].filter(Boolean);
  return lines.join("\\n").slice(0, 1000);
}

export function progressMessage({
  phase, filename, current = 0, total = 0, totalEstimated = false,
  speed = 0, eta = null, elapsed = 0, detail = "", status = ""
}) {
  const safeCurrent = Math.max(0, Number(current) || 0);
  const safeTotal = Math.max(0, Number(total) || 0);
  const safeSpeed = Math.max(0, Number(speed) || 0);
  const percent = safeTotal > 0 ? Math.min(100, Math.floor(safeCurrent * 100 / safeTotal)) : null;
  const heading = phase === "download" ? "⬇️ <b>BEGG · DOWNLOADING</b>" : "⬆️ <b>BEGG · UPLOADING</b>";
  const sizeText = safeTotal > 0
    ? (totalEstimated ? "~" : "") + formatBytes(safeTotal)
    : (safeCurrent > 0 ? formatBytes(safeCurrent) + " transferred · total unknown" : "Detecting file size…");
  const transferText = safeTotal > 0
    ? formatBytes(safeCurrent) + " / " + (totalEstimated ? "~" : "") + formatBytes(safeTotal)
    : formatBytes(safeCurrent) + " transferred";
  const lines = [
    heading,
    status ? " <i>" + escapeHtml(status) + "</i>" : "",
    "",
    "📄 <b>" + escapeHtml(filename || "Preparing video") + "</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "<code>" + progressBar(safeCurrent, safeTotal) + "</code>" + (percent === null ? "" : " <b>" + percent + "%</b>"),
    "📦 <b>Transferred:</b> " + transferText,
    "💾 <b>File size:</b> " + sizeText,
    "⚡ <b>Speed:</b> " + (safeSpeed > 0 ? formatBytes(safeSpeed) + "/s" : "Calculating…"),
    "⏱ <b>ETA:</b> " + (eta !== null && Number.isFinite(Number(eta)) ? formatDuration(eta) : "Calculating…"),
    "🕒 <b>Elapsed:</b> " + formatDuration(elapsed)
  ];
  if (detail) lines.push("", "🔧 " + escapeHtml(detail));
  return lines.join("\n");
}

export function videoCaption(video, index, total) {
  const related = [
    video.models?.length ? "👤 <b>Models:</b> " + escapeHtml(video.models.slice(0, 5).join(", ")) : "",
    video.categories?.length ? "🏷 <b>Categories:</b> " + escapeHtml(video.categories.slice(0, 5).join(", ")) : "",
    video.tags?.length ? "🔖 <b>Tags:</b> " + escapeHtml(video.tags.slice(0, 8).join(", ")) : "",
    video.studio ? "🏢 <b>Studio:</b> " + escapeHtml(video.studio) : "",
    video.views ? "👁 " + escapeHtml(video.views) : "",
    video.quality ? "🎞 <b>Quality:</b> " + escapeHtml(video.quality) : "",
    video.relatedCount ? "🔗 <b>Related videos:</b> " + video.relatedCount + " · use Next to browse" : "",
    video.description ? escapeHtml(String(video.description).replace(/\s+/g, " ").slice(0, 220)) : ""
  ].filter(Boolean);
  return [
    "<b>" + escapeHtml(video.title) + "</b>",
    video.duration ? "⏱ " + escapeHtml(video.duration) : "",
    video.uploader ? "👤 " + escapeHtml(video.uploader) : "",
    ...related,
    "🎬 Result " + (index + 1) + (total ? " of " + total : "")
  ].filter(Boolean).join("\n").slice(0, 1000);
}
