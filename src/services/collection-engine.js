export async function collectSearchResults(provider, query, {
  maxItems = 100,
  pageSize = 10,
  maxPages = 100,
  onPage = () => {}
} = {}) {
  const wanted = Math.max(1, Math.min(1000, Number(maxItems) || 100));
  const size = Math.max(1, Math.min(50, Number(pageSize) || 10));
  const pageLimit = Math.max(1, Math.min(100, Number(maxPages) || 100));
  const videos = [];
  const seen = new Set();
  let reportedTotal = null;
  let pagesScanned = 0;

  for (let page = 1; page <= pageLimit && videos.length < wanted; page++) {
    const result = await provider.search(query, page, size);
    pagesScanned = page;
    if (result.total !== null && result.total !== undefined && result.total !== "" && Number.isFinite(Number(result.total)) && Number(result.total) >= 0) {
      reportedTotal = Number(result.total);
    }
    let added = 0;
    for (const video of result.videos || []) {
      const key = String(video.id || video.url || "");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      videos.push(video);
      added++;
      if (videos.length >= wanted) break;
    }
    await onPage({ page, added, collected: videos.length, reportedTotal });
    if (!added || !(result.videos || []).length) break;
    if (result.hasNext === false) break;
    if (reportedTotal !== null && videos.length >= reportedTotal) break;
    if (reportedTotal !== null && pagesScanned * size >= reportedTotal) break;
  }

  return { query, videos, pagesScanned, reportedTotal, truncated: videos.length >= wanted && reportedTotal !== null && videos.length < reportedTotal };
}

export async function collectPageResults(provider, pageUrl, {
  maxItems = 100,
  pageSize = 10,
  maxPages = 100,
  onPage = () => {}
} = {}) {
  if (typeof provider.collectPage !== "function") {
    throw new Error("This website adapter does not support page-based collection yet.");
  }
  const wanted = Math.max(1, Math.min(1000, Number(maxItems) || 100));
  const size = Math.max(1, Math.min(50, Number(pageSize) || 10));
  const pageLimit = Math.max(1, Math.min(100, Number(maxPages) || 100));
  const videos = [];
  const seen = new Set();
  let reportedTotal = null;
  let pagesScanned = 0;

  for (let page = 1; page <= pageLimit && videos.length < wanted; page++) {
    let result;
    try {
      result = await provider.collectPage(pageUrl, page, size);
    } catch (error) {
      const status = Number(error?.response?.status || error?.status || 0);
      if (page > 1 && (status === 404 || status === 410)) break;
      throw error;
    }
    pagesScanned = page;
    if (result.total !== null && result.total !== undefined && result.total !== "" && Number.isFinite(Number(result.total)) && Number(result.total) >= 0) reportedTotal = Number(result.total);
    let added = 0;
    for (const video of result.videos || []) {
      const key = String(video.id || video.url || "");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      videos.push(video);
      added++;
      if (videos.length >= wanted) break;
    }
    await onPage({ page, added, collected: videos.length, reportedTotal });
    if (!added || !(result.videos || []).length) break;
    if (result.hasNext === false) break;
    if (reportedTotal !== null && videos.length >= reportedTotal) break;
    if (reportedTotal !== null && pagesScanned * size >= reportedTotal) break;
  }
  return { query: pageUrl, videos, pagesScanned, reportedTotal, truncated: videos.length >= wanted && reportedTotal !== null && videos.length < reportedTotal };
}
