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
