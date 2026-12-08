import { open, stat, readFile } from "node:fs/promises";
import { basename } from "node:path";
import PQueue from "p-queue";

const totalPartWorkers = Math.max(4, Math.min(12, Number(process.env.FILENEXT_TOTAL_PART_WORKERS || 8)));
const partUploadQueue = new PQueue({ concurrency: totalPartWorkers });

const API = "https://openfile.one/api/v1";
const SIMPLE_LIMIT = 25 * 1024 * 1024;
const SIMPLE_RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504, 524]);
const MAX_RETRIES = 5;

function authHeaders() {
  const key = process.env.FILENEXT_API_KEY;
  if (!key) throw new Error("FILENEXT_API_KEY is not configured. Add it to Colab Secrets.");
  return { Authorization: "Bearer " + key };
}

async function requestJson(path, { method = "GET", body, timeout = 120000 } = {}) {
  const response = await fetch(API + path, {
    method,
    headers: { ...authHeaders(), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout)
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text.slice(0, 500) }; }
  if (!response.ok) throw new Error("FileNext " + method + " " + path + " failed (" + response.status + "): " + (data.error || data.message || text).toString().slice(0, 500));
  return data;
}

async function retryPart(url, bytes, partNumber, onRetry) {
  let lastError;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: bytes,
        signal: AbortSignal.timeout(600000)
      });
      if (!response.ok) throw new Error("part " + partNumber + " returned HTTP " + response.status);
      return;
    } catch (error) {
      lastError = error;
      if (attempt === MAX_RETRIES - 1) break;
      onRetry?.(partNumber, attempt + 1, error);
      await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }
  throw lastError;
}

export async function uploadFileNext(path, { name = basename(path), onProgress = () => {}, uploadId = null } = {}) {
  const fileInfo = await stat(path);
  if (!fileInfo.size) throw new Error("FileNext cannot upload an empty file.");
  if (fileInfo.size <= SIMPLE_LIMIT) {
    const bytes = await readFile(path);
    const form = new FormData();
    form.set("file", new Blob([bytes], { type: "video/mp4" }), name);
    form.set("name", name);
    const response = await fetch(API + "/upload", {
      method: "POST",
      headers: authHeaders(),
      body: form,
      signal: AbortSignal.timeout(900000)
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 500) }; }
    if (response.ok) {
      onProgress(fileInfo.size, fileInfo.size);
      return data;
    }
    if (!SIMPLE_RETRYABLE_STATUSES.has(response.status)) {
      throw new Error("FileNext upload failed (" + response.status + "): " + (data.error || text).toString().slice(0, 500));
    }
    // Cloudflare 524 and transient gateway errors can happen on the single-request
    // endpoint even for modest files. Fall through to resumable multipart upload.
    console.warn("[FileNext] Simple upload returned HTTP " + response.status + "; retrying with chunked upload.");
  }

  const upload = uploadId
    ? await requestJson("/uploads/" + encodeURIComponent(uploadId))
    : await requestJson("/uploads", {
        method: "POST",
        body: { name, size: fileInfo.size, mime: "video/mp4" }
      });
  uploadId = upload.upload_id || uploadId;
  const partSize = Number(upload.part_size);
  const partCount = Number(upload.part_count);
  if (!uploadId || !partSize || !partCount) throw new Error("FileNext returned an invalid chunked-upload session.");

  const storedResponse = upload.uploaded_parts ? upload : await requestJson("/uploads/" + encodeURIComponent(uploadId));
  const completedParts = new Set((storedResponse.uploaded_parts || upload.uploaded_parts || []).map(part => Number(part.part_number)));
  const handle = await open(path, "r");
  let transferred = [...(storedResponse.uploaded_parts || upload.uploaded_parts || [])].reduce((sum, part) => sum + Number(part.size || 0), 0);
  onProgress(transferred, fileInfo.size);
  try {
    const urls = new Map((upload.parts || []).map(part => [Number(part.part_number), part.url]));
    const pending = [];
    for (let number = 1; number <= partCount; number++) {
      if (!completedParts.has(number)) pending.push(number);
    }
    const missingUrls = pending.filter(number => !urls.has(number));
    // Fetch signed URLs in API-sized batches before starting parallel workers.
    for (let i = 0; i < missingUrls.length; i += 20) {
      const refreshed = await requestJson("/uploads/" + encodeURIComponent(uploadId) + "/parts", {
        method: "POST", body: { part_numbers: missingUrls.slice(i, i + 20) }
      });
      for (const part of refreshed.parts || []) urls.set(Number(part.part_number), part.url);
    }

    // Per-file workers can be higher, but a shared queue caps total network
    // concurrency across simultaneous FileNext uploads to avoid bandwidth collapse.
    const concurrency = Math.max(1, Math.min(12, Number(process.env.FILENEXT_PART_WORKERS || 8)));
    let nextIndex = 0;
    let firstError = null;
    const uploadPart = number => partUploadQueue.add(async () => {
      const offset = (number - 1) * partSize;
      const length = Math.min(partSize, fileInfo.size - offset);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw new Error("Could not read FileNext upload part " + number + ".");
      for (let attempt = 0; ; attempt++) {
        try {
          let url = urls.get(number);
          if (!url) {
            const refreshed = await requestJson("/uploads/" + encodeURIComponent(uploadId) + "/parts", {
              method: "POST", body: { part_numbers: [number] }
            });
            url = refreshed.parts?.find(part => Number(part.part_number) === number)?.url;
            if (url) urls.set(number, url);
          }
          if (!url) throw new Error("FileNext did not return a signed URL for part " + number + ".");
          await retryPart(url, buffer, number);
          break;
        } catch (error) {
          urls.delete(number);
          if (attempt >= 2) {
            error.message = "FileNext upload interrupted at part " + number + "/" + partCount + " (upload ID " + uploadId + "): " + error.message;
            throw error;
          }
          await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
        }
      }
      completedParts.add(number);
      transferred += length;
      onProgress(Math.min(transferred, fileInfo.size), fileInfo.size);
    });
    const worker = async () => {
      while (!firstError) {
        const index = nextIndex++;
        if (index >= pending.length) return;
        try { await uploadPart(pending[index]); }
        catch (error) { firstError ||= error; return; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));
    if (firstError) throw firstError;
  } catch (error) {
    error.message += " Resume ID: " + uploadId;
    throw error;
  } finally {
    await handle.close();
  }
  return requestJson("/uploads/" + encodeURIComponent(uploadId) + "/complete", { method: "POST", timeout: 300000 });
}
