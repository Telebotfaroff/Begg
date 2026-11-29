export function formatBytes(bytes) {
  if (!Number.isFinite(Number(bytes)) || Number(bytes) < 0) return "Unknown";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = Number(bytes), index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
  return value.toFixed(index ? 1 : 0) + " " + units[index];
}

export function formatDuration(seconds) {
  if (!Number.isFinite(Number(seconds)) || seconds < 0) return "Calculating…";
  const value = Math.ceil(seconds);
  if (value < 60) return value + "s";
  if (value < 3600) return Math.floor(value / 60) + "m " + (value % 60) + "s";
  return Math.floor(value / 3600) + "h " + Math.floor((value % 3600) / 60) + "m";
}

export function progressBar(current, total, width = 12) {
  const ratio = total > 0 ? Math.max(0, Math.min(1, current / total)) : 0;
  const filled = Math.round(ratio * width);
  return "▰".repeat(filled) + "▱".repeat(width - filled);
}

export function progressMessage({ phase, filename, current = 0, total = 0, totalEstimated = false, speed = 0, eta = null, elapsed = 0, detail = "" }) {
  const percent = total > 0 ? Math.min(100, Math.floor(current * 100 / total)) : null;
  const lines = [
    phase === "download" ? "⬇️ <b>DOWNLOADING TO COLAB</b>" : "⬆️ <b>UPLOADING TO TELEGRAM</b>",
    "",
    "📁 <b>File:</b> " + escapeHtml(filename || "Preparing video"),
    "📦 <b>Size:</b> " + (total > 0 ? (totalEstimated ? "~" : "") + formatBytes(total) : (current > 0 ? formatBytes(current) + " downloaded • total unknown" : "Detecting…")),
    progressBar(current, total) + (percent === null ? "" : " <b>" + percent + "%</b>"),
    "⚡ <b>Speed:</b> " + (speed > 0 ? formatBytes(speed) + "/s" : "Calculating…"),
    "⏳ <b>ETA:</b> " + (eta !== null && Number.isFinite(eta) ? formatDuration(eta) : "Calculating…"),
    "🕒 <b>Elapsed:</b> " + formatDuration(elapsed)
  ];
  if (detail) lines.push("", "ℹ️ " + escapeHtml(detail));
  return lines.join("\n");
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

export function videoCaption(video, index, total) {
  return [
    "<b>" + escapeHtml(video.title) + "</b>",
    video.duration ? "⏱ " + escapeHtml(video.duration) : "",
    video.uploader ? "👤 " + escapeHtml(video.uploader) : "",
    "🎬 Result " + (index + 1) + (total ? " of " + total : "")
  ].filter(Boolean).join("\n");
}
