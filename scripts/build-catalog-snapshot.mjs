#!/usr/bin/env node
// Build a GitHub-hosted, read-only snapshot of CinemaBox home/catalog rows.
// Source: CinemaBox API directly. No Cloudflare, database, KV, R2, or server.
import fs from "node:fs";
import path from "node:path";

const BASES = [
  "https://pucinema.albox.co/api/v4",
  "https://cinema.albox.co/api/v4",
];
const HEADERS = {
  Accept: "application/json",
  "Accept-Language": "ar",
  "User-Agent": "okhttp/4.12.0",
};
const PAGE_SIZE = 100;
const MAX_PAGES = 200;
const CONCURRENCY = 5;
const OUT = path.resolve("catalog-data");
const TMP = path.resolve(".catalog-data-new");

async function getJson(pathname, tries = 4) {
  let last = "unknown error";
  for (let attempt = 0; attempt < tries; attempt++) {
    for (const base of BASES) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(`${base}/${pathname}`, {
          headers: HEADERS,
          signal: controller.signal,
        });
        if (!response.ok) {
          last = `HTTP ${response.status} from ${base}`;
          continue;
        }
        const body = await response.json();
        if (!body || typeof body !== "object") throw new Error("invalid JSON object");
        return body;
      } catch (error) {
        last = error?.message || String(error);
      } finally {
        clearTimeout(timer);
      }
    }
    if (attempt + 1 < tries) await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
  }
  throw new Error(`CinemaBox API ${pathname}: ${last}`);
}

async function pool(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await fn(items[index], index);
    }
  }));
}

function uniqueItems(items) {
  const seen = new Set();
  return items.filter((item) => {
    const id = Number(item?.id);
    const type = String(item?.type || "");
    if (!Number.isInteger(id) || id <= 0 || !type) return false;
    const key = `${type}:${id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function main() {
  const home = await getJson("home");
  if (!Array.isArray(home.sections) || home.sections.length < 8) {
    throw new Error(`Home response incomplete: ${home.sections?.length || 0} sections`);
  }

  const generatedAt = new Date().toISOString();
  const paged = home.sections.filter((section) => section?.linker && Number.isInteger(Number(section.id)));
  const firstPages = new Map();

  await pool(paged, 4, async (section) => {
    const body = await getJson(`home/section/${Number(section.id)}/more?page_size=${PAGE_SIZE}&page_number=1`);
    if (!Array.isArray(body.results) || body.results.length === 0) {
      throw new Error(`Section ${section.id} (${section.title}) returned no first page`);
    }
    const totalPages = Number(body.pagination?.total_pages) || 1;
    if (totalPages > MAX_PAGES) throw new Error(`Section ${section.id} exceeds page cap: ${totalPages}`);
    firstPages.set(Number(section.id), { totalPages, results: body.results });
  });

  const pending = [];
  for (const section of paged) {
    const first = firstPages.get(Number(section.id));
    for (let page = 2; page <= first.totalPages; page++) pending.push({ sectionId: Number(section.id), page });
  }
  const extraPages = new Map(paged.map((section) => [Number(section.id), []]));
  await pool(pending, CONCURRENCY, async ({ sectionId, page }) => {
    const body = await getJson(`home/section/${sectionId}/more?page_size=${PAGE_SIZE}&page_number=${page}`);
    if (!Array.isArray(body.results)) throw new Error(`Section ${sectionId} page ${page} has no results array`);
    extraPages.get(sectionId).push({ page, results: body.results });
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(TMP, "sections"), { recursive: true });
  const index = {
    schemaVersion: 1,
    source: "CinemaBox API",
    generatedAt,
    pageSize: PAGE_SIZE,
    sectionCount: home.sections.length,
    sections: [],
  };

  for (const section of home.sections) {
    const id = Number(section.id);
    const first = firstPages.get(id);
    const sourcePages = first
      ? [first, ...(extraPages.get(id) || []).sort((a, b) => a.page - b.page)]
      : [{ results: Array.isArray(section.data) ? section.data : [] }];
    const pageFiles = [];
    let itemCount = 0;

    for (let i = 0; i < sourcePages.length; i++) {
      const items = first ? uniqueItems(sourcePages[i].results) : sourcePages[i].results;
      const pagePath = `sections/${id}/page-${String(i + 1).padStart(3, "0")}.json`;
      fs.mkdirSync(path.dirname(path.join(TMP, pagePath)), { recursive: true });
      fs.writeFileSync(path.join(TMP, pagePath), JSON.stringify({
        schemaVersion: 1,
        generatedAt,
        sectionId: id,
        page: i + 1,
        pageSize: PAGE_SIZE,
        itemCount: items.length,
        items,
      }));
      pageFiles.push(pagePath);
      itemCount += items.length;
    }

    index.sections.push({
      id,
      title: String(section.title || ""),
      sectionType: String(section.section_type || ""),
      linker: section.linker || null,
      itemCount,
      pageCount: pageFiles.length,
      paginated: Boolean(first),
      pagePathTemplate: `sections/${id}/page-{page}.json`,
      pages: pageFiles,
    });
  }

  fs.writeFileSync(path.join(TMP, "home.json"), JSON.stringify(home));
  fs.writeFileSync(path.join(TMP, "index.json"), JSON.stringify(index, null, 2));
  fs.writeFileSync(path.join(TMP, "README.md"), [
    "# CinemaBox catalog snapshot",
    "",
    `Generated: ${generatedAt}`,
    "",
    "This folder contains read-only JSON snapshots fetched directly from the public CinemaBox API.",
    "Movie and series details are intentionally fetched directly by the app; this snapshot stores catalog rows only.",
    "The app should cache these rows locally (Room/SQLite) and use the live API when a detail is missing or needs refresh.",
    "",
    "- `index.json`: section directory, page counts, and page paths",
    "- `home.json`: original home response",
    "- `sections/{id}/page-NNN.json`: one page per file; fetch page 1 for home and later pages only when needed",
    "",
    "No Cloudflare, D1, R2, KV, Worker, or separate server is used by this builder.",
    "",
  ].join("\n"));

  const totalItems = index.sections.reduce((sum, section) => sum + section.itemCount, 0);
  if (totalItems < 100) throw new Error(`Snapshot looks incomplete: only ${totalItems} rows`);

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.renameSync(TMP, OUT);
  console.log(`GitHub catalog snapshot built: ${index.sectionCount} sections, ${totalItems} rows, ${pending.length + paged.length} pagination requests`);
  for (const section of index.sections) {
    console.log(`- ${section.id} ${section.title}: ${section.itemCount} rows${section.paginated ? " (paged)" : ""}`);
  }
}

main().catch((error) => {
  fs.rmSync(TMP, { recursive: true, force: true });
  console.error(error);
  process.exitCode = 1;
});
