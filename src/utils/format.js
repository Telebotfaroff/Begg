export function formatBytes(bytes) {
  if (!Number.isFinite(Number(bytes))) return "unknown";
  const units = ["B", "KB", "MB", "GB"];
  let value = Number(bytes), index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
  return value.toFixed(index ? 1 : 0) + " " + units[index];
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
