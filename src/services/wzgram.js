import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

export class WzgramUploader {
  constructor() {
    this.process = null;
    this.pending = new Map();
    this.ready = false;
    this.startPromise = null;
    // A second guard inside the uploader guarantees one MTProto send at a time,
    // even if a future caller bypasses the application-level Telegram queue.
    this.uploadChain = Promise.resolve();
  }

  start() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolveReady, reject) => {
      console.log("[BEGG] Launching WZGram Python worker…");
      const child = spawn(process.env.PYTHON || "python", ["-u", "worker/wzgram_uploader.py"], {
        stdio: ["pipe", "pipe", "pipe"], env: process.env
      });
      this.process = child;
      let buffer = "";
      let readyResolved = false;
      let settled = false;
      const startupTimer = setTimeout(() => {
        if (!readyResolved) {
          const error = new Error("WZGram worker did not become ready within 90 seconds. Check the [WZGram] logs above.");
          console.error("[BEGG] " + error.message);
          finishReject(error);
        }
      }, 90000);
      const finishReject = error => {
        if (!settled) {
          settled = true;
          this.ready = false;
          clearTimeout(startupTimer);
          if (this.startPromise) this.startPromise = null;
          reject(error);
          if (!child.killed) child.kill("SIGTERM");
        }
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let event;
          try { event = JSON.parse(line); }
          catch { console.log("[WZGram worker stdout] " + line); continue; }
          if (event.event === "ready") {
            this.ready = true;
            readyResolved = true;
            settled = true;
            clearTimeout(startupTimer);
            console.log("[BEGG] WZGram worker is ready.");
            resolveReady();
            continue;
          }
          if (event.event === "fatal") {
            console.error("[WZGram] Fatal worker error:", event.error);
            if (event.traceback) console.error(event.traceback);
            finishReject(new Error(event.error || "WZGram worker failed"));
            continue;
          }
          const task = this.pending.get(event.job_id);
          if (!task) continue;
          if (event.event === "progress") task.onProgress?.(event.current, event.total);
          if (event.event === "success") { this.pending.delete(event.job_id); task.resolve(event); }
          if (event.event === "failure") { this.pending.delete(event.job_id); task.reject(new Error(event.error || "WZGram upload failed")); }
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => process.stderr.write(chunk));
      child.on("error", error => finishReject(error));
      child.on("exit", code => {
        this.ready = false;
        if (this.process === child) this.process = null;
        const error = new Error("WZGram worker exited (" + code + ")");
        if (!readyResolved) finishReject(error);
        for (const task of this.pending.values()) task.reject(error);
        this.pending.clear();
        this.startPromise = null;
      });
    });
    return this.startPromise;
  }

  upload(job) {
    const run = this.uploadChain.then(() => this.performUpload(job));
    this.uploadChain = run.catch(() => {});
    return run;
  }

  async performUpload(job) {
    await this.start();
    if (!this.ready || !this.process || !this.process.stdin.writable) {
      throw new Error("WZGram worker is not writable; the next queued upload will reconnect it.");
    }
    const jobId = randomUUID();
    const payload = { ...job, jobId, path: resolve(job.path) };
    return new Promise((resolveTask, rejectTask) => {
      this.pending.set(jobId, { resolve: resolveTask, reject: rejectTask, onProgress: job.onProgress });
      this.process.stdin.write(JSON.stringify(payload) + "\n", error => {
        if (error) {
          this.pending.delete(jobId);
          rejectTask(error);
        }
      });
    });
  }

  stop() {
    if (this.process && !this.process.killed) this.process.kill("SIGTERM");
  }
}
