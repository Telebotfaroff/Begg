import test from "node:test";
import assert from "node:assert/strict";
import * as provider from "../src/providers/watchhentai.js";

test("provider exports all expected entry points", () => {
  for (const name of ["getHomepage","getSeriesPage","getEpisodesPage","getSeriesDetails","getEpisodeDetails","getDownloadDetails","getPlayerDetails","decodePlayerUrl","search"]) {
    assert.equal(typeof provider[name], "function", name);
  }
});

test("base URL is stable", () => {
  assert.equal(provider.BASE_URL, "https://watchhentai.net");
});

test("decoder safely handles missing input", () => {
  assert.equal(provider.decodePlayerUrl(""), null);
});
