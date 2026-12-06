import test from "node:test";
import assert from "node:assert/strict";
import { collectSearchResults, collectPageResults } from "../src/services/collection-engine.js";

test("collects multiple pages and removes duplicate video IDs", async () => {
  const provider = {
    async search(_query, page) {
      if (page === 1) return { total: 3, videos: [{ id: "a", url: "/a" }, { id: "b", url: "/b" }] };
      if (page === 2) return { total: 3, videos: [{ id: "b", url: "/b" }, { id: "c", url: "/c" }] };
      return { total: 3, videos: [] };
    }
  };
  const result = await collectSearchResults(provider, "demo", { maxItems: 10, pageSize: 2 });
  assert.deepEqual(result.videos.map(video => video.id), ["a", "b", "c"]);
  assert.equal(result.pagesScanned, 2);
  assert.equal(result.reportedTotal, 3);
});

test("respects a customised maximum result count", async () => {
  let calls = 0;
  const provider = {
    async search() {
      calls++;
      return { total: 100, videos: Array.from({ length: 10 }, (_, i) => ({ id: String((calls - 1) * 10 + i) })) };
    }
  };
  const result = await collectSearchResults(provider, "demo", { maxItems: 15, pageSize: 10 });
  assert.equal(result.videos.length, 15);
  assert.equal(result.pagesScanned, 2);
  assert.equal(calls, 2);
});

test("crawls website page pagination and removes duplicates", async () => {
  const provider = {
    async collectPage(_url, page) {
      if (page === 1) return { total: 3, videos: [{ id: "x" }, { id: "y" }] };
      if (page === 2) return { total: 3, videos: [{ id: "y" }, { id: "z" }] };
      return { total: 3, videos: [] };
    }
  };
  const result = await collectPageResults(provider, "https://example.com/category/", { maxItems: 10, pageSize: 2 });
  assert.deepEqual(result.videos.map(video => video.id), ["x", "y", "z"]);
  assert.equal(result.pagesScanned, 2);
});
