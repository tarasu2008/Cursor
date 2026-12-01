#!/usr/bin/env node
/**
 * Downloads all remote original HD images (slots 11..50 of every category and
 * subcategory, 9,040 files) into:
 *   public/samples/originals/categories/<categoryId>-<slot>.jpg
 *   public/samples/originals/subcategories/<subcategoryId>-<slot>.jpg
 *
 * - Resumable: files that already exist are skipped, so re-running retries only what is missing.
 * - Backs off on rate limits (HTTP 429) and server errors (5xx), honouring Retry-After.
 * - Caps parallel requests per host so no single CDN gets flooded.
 * - Writes every failure (with reason) to public/samples/originals/failed-downloads.json.
 *
 * Usage (from the repo root or from lumenstock/):
 *   node lumenstock/scripts/download-all-images.mjs
 *   node lumenstock/scripts/download-all-images.mjs --concurrency=8
 *   node lumenstock/scripts/download-all-images.mjs --limit=20   (quick test)
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXPANDED_JSON = path.join(ROOT, "src", "data", "expandedAssets.json");
const ORIGINALS_ROOT = path.join(ROOT, "public", "samples", "originals");
const FAILURE_LOG = path.join(ORIGINALS_ROOT, "failed-downloads.json");

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const found = args.find((a) => a.startsWith(`--${name}=`));
  const n = found ? Number.parseInt(found.split("=")[1], 10) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const CONCURRENCY = Math.min(24, getArg("concurrency", 8));
const LIMIT = getArg("limit", 0);
const MAX_ATTEMPTS = 6;
const TIMEOUT_MS = 45_000;
const MIN_BYTES = 4_000;

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 LumenstockLocalSync/2.0";

// Parallel requests allowed per CDN host (keeps us under each provider's rate limits)
const HOST_LIMITS = {
  "cdn.stocksnap.io": 3,
  "pd.w.org": 3,
  "live.staticflickr.com": 4,
  "images.rawpixel.com": 3,
  "images-assets.nasa.gov": 3,
};
const DEFAULT_HOST_LIMIT = 4;

const hostActive = new Map();
const hostWaiters = new Map();

async function acquireHost(host) {
  const limit = HOST_LIMITS[host] ?? DEFAULT_HOST_LIMIT;
  const active = hostActive.get(host) ?? 0;
  if (active < limit) {
    hostActive.set(host, active + 1);
    return;
  }
  await new Promise((resolve) => {
    const queue = hostWaiters.get(host) ?? [];
    queue.push(resolve);
    hostWaiters.set(host, queue);
  });
}

function releaseHost(host) {
  const queue = hostWaiters.get(host);
  if (queue && queue.length > 0) {
    const next = queue.shift();
    next();
  } else {
    hostActive.set(host, Math.max(0, (hostActive.get(host) ?? 1) - 1));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function localPathForItem(item) {
  const slot = item.id.split("-").pop() || "11";
  if (item.subcategoryId) {
    return path.join(ORIGINALS_ROOT, "subcategories", `${item.subcategoryId}-${slot}.jpg`);
  }
  return path.join(ORIGINALS_ROOT, "categories", `${item.categoryIds[0]}-${slot}.jpg`);
}

function retryDelayMs(res, attempt) {
  const retryAfter = res?.headers?.get?.("retry-after");
  if (retryAfter) {
    const seconds = Number.parseFloat(retryAfter);
    if (Number.isFinite(seconds)) return Math.min(60_000, seconds * 1000);
  }
  const base = Math.min(30_000, 2 ** attempt * 1000);
  return base + Math.floor(Math.random() * 800);
}

async function downloadFile(url, destPath) {
  const host = new URL(url).host;
  let lastReason = "unknown";

  await acquireHost(host);
  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      let res;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
        res = await fetch(url, {
          headers: { "User-Agent": UA, Accept: "image/avif,image/webp,image/*,*/*;q=0.8", Referer: "https://lumenstock.cursor.app/" },
          redirect: "follow",
          signal: controller.signal,
        });
        clearTimeout(timer);
      } catch (err) {
        lastReason = err?.name === "AbortError" ? "timeout" : `network: ${err?.message ?? "error"}`;
        if (attempt < MAX_ATTEMPTS) await sleep(retryDelayMs(null, attempt));
        continue;
      }

      if (res.ok) {
        const type = res.headers.get("content-type") || "";
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < MIN_BYTES) return { ok: false, reason: `too small (${buf.length} bytes)` };
        if (type && !type.startsWith("image/")) {
          lastReason = `not an image (${type})`;
          if (attempt < MAX_ATTEMPTS) await sleep(retryDelayMs(null, attempt));
          continue;
        }
        const tmp = `${destPath}.tmp`;
        writeFileSync(tmp, buf);
        renameSync(tmp, destPath);
        return { ok: true, bytes: buf.length };
      }

      lastReason = `HTTP ${res.status}`;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable) return { ok: false, reason: lastReason };
      if (attempt < MAX_ATTEMPTS) await sleep(retryDelayMs(res, attempt));
    }
    return { ok: false, reason: lastReason };
  } finally {
    releaseHost(host);
  }
}

async function main() {
  mkdirSync(path.join(ORIGINALS_ROOT, "categories"), { recursive: true });
  mkdirSync(path.join(ORIGINALS_ROOT, "subcategories"), { recursive: true });

  const all = JSON.parse(readFileSync(EXPANDED_JSON, "utf8"));
  let remoteItems = all.filter((item) => typeof item.imageUrl === "string" && item.imageUrl.startsWith("https://"));
  if (LIMIT > 0) remoteItems = remoteItems.slice(0, LIMIT);

  const todo = remoteItems.filter((item) => {
    const dest = localPathForItem(item);
    return !(existsSync(dest) && statSync(dest).size > MIN_BYTES);
  });

  console.log(`Lumenstock original HD image sync`);
  console.log(`  Remote originals in catalog: ${remoteItems.length}`);
  console.log(`  Already on disk (skipped):   ${remoteItems.length - todo.length}`);
  console.log(`  To download now:             ${todo.length}`);
  console.log(`  Parallel workers: ${CONCURRENCY} (per-host limits: ${Object.entries(HOST_LIMITS).map(([h, l]) => `${h}=${l}`).join(", ")})`);
  console.log(`  Target folder: ${ORIGINALS_ROOT}\n`);

  let next = 0;
  let downloaded = 0;
  let failed = 0;
  let totalBytes = 0;
  const failures = [];
  const startedAt = Date.now();
  const finished = () => downloaded + failed;

  async function worker() {
    while (true) {
      const current = next;
      next += 1;
      if (current >= todo.length) return;
      const item = todo[current];
      const dest = localPathForItem(item);
      const res = await downloadFile(item.imageUrl, dest);
      if (res.ok) {
        downloaded += 1;
        totalBytes += res.bytes;
      } else {
        failed += 1;
        failures.push({ id: item.id, url: item.imageUrl, file: path.relative(ROOT, dest), reason: res.reason });
      }
      const done = finished();
      if (done % 100 === 0 || done === todo.length) {
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0);
        const mb = (totalBytes / (1024 * 1024)).toFixed(0);
        console.log(`[${done}/${todo.length}] downloaded=${downloaded} (${mb} MB) failed=${failed} elapsed=${elapsed}s`);
      }
    }
  }

  if (todo.length > 0) {
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  }

  writeFileSync(FAILURE_LOG, JSON.stringify(failures, null, 2));

  const onDiskNow = remoteItems.filter((item) => {
    const dest = localPathForItem(item);
    return existsSync(dest) && statSync(dest).size > MIN_BYTES;
  }).length;

  console.log(`\nSummary`);
  console.log(`  Originals on disk: ${onDiskNow} / ${remoteItems.length}`);
  console.log(`  Downloaded this run: ${downloaded}`);
  console.log(`  Failed this run:     ${failed}`);

  if (failures.length > 0) {
    const byReason = {};
    for (const f of failures) byReason[f.reason] = (byReason[f.reason] || 0) + 1;
    console.log(`  Failure reasons:`);
    for (const [reason, count] of Object.entries(byReason).sort((a, b) => b[1] - a[1])) {
      console.log(`    ${count} × ${reason}`);
    }
    console.log(`  Full list saved to ${path.relative(ROOT, FAILURE_LOG)}`);
    console.log(`  Re-run the same command to retry only the missing files.`);
    process.exitCode = 1;
  } else {
    console.log(`  All ${remoteItems.length} original HD images are on disk.`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
