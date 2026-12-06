import test from "node:test";
import assert from "node:assert/strict";
import { normalizeUrl, parseVideoPage } from "../src/providers/watchporn.js";

test("normalizes WatchPorn URLs and rejects other hosts", () => {
  assert.equal(normalizeUrl("https://watchporn.to/video/123/demo/"), "https://watchporn.to/video/123/demo/");
  assert.throws(() => normalizeUrl("https://example.com/video/123/"), /WatchPorn/);
});

test("extracts video metadata and fresh quality URLs", () => {
  const html = "<html><head><meta property='og:title' content='Demo scene'><meta property='og:description' content='A demo description'><meta property='og:image' content='https://watchporn.to/preview.jpg'></head><body><h1 class='wp-vi__title'>Demo scene</h1><div class='wp-vmeta'><span>1.2K views</span><span>17:09</span></div><div class='wp-castrow'><a href='/models/demo-star/'>Demo Star</a></div><div class='wp-chips'><a href='/categories/demo/'>Demo Category</a></div><a class='wp-studio'>Demo Studio</a><script>var flashvars = { video_url: 'https://watchporn.to/get_file/720.mp4/?token=abc', video_alt_url: 'https://watchporn.to/get_file/1080.mp4/?token=def' };</script></body></html>";
  const result = parseVideoPage(html, "https://watchporn.to/video/123/demo/");
  assert.equal(result.title, "Demo scene");
  assert.equal(result.description, "A demo description");
  assert.equal(result.duration, 1029);
  assert.equal(result.thumbnail, "https://watchporn.to/preview.jpg");
  assert.deepEqual(result.models, ["Demo Star"]);
  assert.deepEqual(result.categories, ["Demo Category"]);
  assert.equal(result.studio, "Demo Studio");
  assert.match(result.videoUrl, /720\.mp4/);
  assert.match(result.hdUrl, /1080\.mp4/);
  assert.equal(result.quality, "1080p / 720p");
});
