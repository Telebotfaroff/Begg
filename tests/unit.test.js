import test from "node:test";
import assert from "node:assert/strict";
import { formatBytes, escapeHtml, videoCaption } from "../src/utils/format.js";

test("formats byte sizes", () => {
  assert.equal(formatBytes(1024), "1.00 KB");
  assert.equal(formatBytes(1024 * 1024), "1.00 MB");
});

test("escapes HTML in video metadata", () => {
  assert.equal(escapeHtml('<b "x">&'), "&lt;b &quot;x&quot;&gt;&amp;");
});

test("builds safe Telegram card captions", () => {
  const caption = videoCaption({ title: "<hello>", duration: "01:20", uploader: "user" }, 0, 4);
  assert.match(caption, /&lt;hello&gt;/);
  assert.match(caption, /01:20/);
  assert.match(caption, /Result 1 of 4/);
});


import { createTelegramStatusEditor } from "../src/utils/telegram-status.js";

test("Telegram status editor serializes edits and skips duplicate notifications", async () => {
  const calls = [];
  const api = {
    async editMessageText(chatId, messageId, text) {
      calls.push({ chatId, messageId, text, at: Date.now() });
    },
    async sendMessage() { throw new Error("unexpected sendMessage"); }
  };
  const editor = createTelegramStatusEditor(api, 123, 456, { minIntervalMs: 0 });
  await Promise.all([
    editor.editMessageText(123, 456, "queued"),
    editor.editMessageText(123, 456, "downloading"),
    editor.editMessageText(123, 456, "downloading")
  ]);
  assert.deepEqual(calls.map(call => call.text), ["queued", "downloading"]);
});

test("Telegram status editor retries Telegram flood limits", async () => {
  let attempts = 0;
  const api = {
    async editMessageText() {
      attempts++;
      if (attempts === 1) {
        const error = new Error("Too Many Requests");
        error.parameters = { retry_after: 0 };
        throw error;
      }
    },
    async sendMessage() { throw new Error("unexpected sendMessage"); }
  };
  const editor = createTelegramStatusEditor(api, 123, 456, { minIntervalMs: 0 });
  await editor.editMessageText(123, 456, "progress");
  assert.equal(attempts, 2);
});

test("Telegram status editor recreates a deleted status message", async () => {
  const calls = [];
  const api = {
    async editMessageText() { throw new Error("message to edit not found"); },
    async sendMessage(chatId, text) { calls.push({ chatId, text }); return { message_id: 789 }; }
  };
  const editor = createTelegramStatusEditor(api, 123, 456, { minIntervalMs: 0 });
  await editor.editMessageText(123, 456, "still working");
  assert.deepEqual(calls, [{ chatId: 123, text: "still working" }]);
});
