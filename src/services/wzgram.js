import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

export class WzgramUploader {
  constructor() {
    this.process = null;
    this.pending = new Map();
    this.ready = false;
    this.startPromise = null;
  }

  start() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolveReady, reject) => {
      const child = spawn(process.env.PYTHON || "python", ["worker/wzgram_uploader.py"], {
        stdio: ["pipe", "pipe", "pipe"], env: process.env
      });
      this.process = child;
      let buffer = "";
      let readyResolved = false;
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event.event === "ready") { this.ready = true; readyResolved = true; resolveReady(); continue; }
          if (event.event === "fatal") { reject(new Error(event.error || "WZGram worker failed")); continue; }
          const task = this.pending.get(event.job_id);
          if (!task) continue;
          if (event.event === "progress") task.onProgress?.(event.current, event.total);
          if (event.event === "success") { this.pending.delete(event.job_id); task.resolve(event); }
          if (event.event === "failure") { this.pending.delete(event.job_id); task.reject(new Error(event.error || "WZGram upload failed")); }
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => process.stderr.write("[WZGram] " + chunk));
      child.on("error", error => { this.startPromise = null; reject(error); });
      child.on("exit", code => {
        this.ready = false;
        const error = new Error("WZGram worker exited (" + code + ")");
        if (!readyResolved) reject(error);
        for (const task of this.pending.values()) task.reject(error);
        this.pending.clear();
        this.startPromise = null;
      });
    });
    return this.startPromise;
  }

  async upload(job) {
    await this.start();
    const jobId = randomUUID();
    const payload = { ...job, jobId, path: resolve(job.path) };
    return new Promise((resolveTask, rejectTask) => {
      this.pending.set(jobId, { resolve: resolveTask, reject: rejectTask, onProgress: job.onProgress });
      this.process.stdin.write(JSON.stringify(payload) + "\n", error => {
        if (error) { this.pending.delete(jobId); rejectTask(error); }
      });
    });
  }

  stop() {
    if (this.process && !this.process.killed) this.process.kill("SIGTERM");
  }
}
