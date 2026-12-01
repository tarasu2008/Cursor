#!/usr/bin/env node
/**
 * Downloads all 9,040 remote original HD images (slots 11..50 across all 48
 * categories and 178 subcategories) into:
 *   public/samples/originals/categories/<categoryId>-<slot>.jpg
 *   public/samples/originals/subcategories/<subcategoryId>-<slot>.jpg
 *
 * Usage:
 *   npm run images:download-local
 *   node scripts/download-all-images.mjs --concurrency=16
 *   node scripts/download-all-images.mjs --limit=20   (quick test)
 *
 * Once downloaded, set NEXT_PUBLIC_USE_LOCAL_IMAGES=true in .env.local to serve
 * all 11,300 images directly from your local project folder.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXPANDED_JSON = path.join(ROOT, "src", "data", "expandedAssets.json");
const ORIGINALS_ROOT = path.join(ROOT, "public", "samples", "originals");

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const found = args.find((a) => a.startsWith(`--${name}=`));
  return found ? Number.parseInt(found.split("=")[1], 10) || fallback : fallback;
};
const CONCURRENCY = Math.max(1, Math.min(24, getArg("concurrency", 12)));
const LIMIT = getArg("limit", 0);

const UA = "LumenstockLocalSync/1.0 (+https://lumenstock.cursor.app)";

function localPathForItem(item) {
  const slot = item.id.split("-").pop() || "11";
  if (item.subcategoryId) {
    return path.join(ORIGINALS_ROOT, "subcategories", `${item.subcategoryId}-${slot}.jpg`);
  }
  return path.join(ORIGINALS_ROOT, "categories", `${item.categoryIds[0]}-${slot}.jpg`);
}

async function downloadFile(url, destPath, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "image/*,*/*;q=0.8" },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          continue;
        }
        return { ok: false, reason: `HTTP ${res.status}` };
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 4000) {
        return { ok: false, reason: "Image too small" };
      }
      const tmp = `${destPath}.tmp`;
      writeFileSync(tmp, buf);
      renameSync(tmp, destPath);
      return { ok: true, bytes: buf.length };
    } catch (err) {
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      return { ok: false, reason: err instanceof Error ? err.message : "fetch error" };
    }
  }
  return { ok: false, reason: "failed" };
}

async function main() {
  mkdirSync(path.join(ORIGINALS_ROOT, "categories"), { recursive: true });
  mkdirSync(path.join(ORIGINALS_ROOT, "subcategories"), { recursive: true });

  const all = JSON.parse(readFileSync(EXPANDED_JSON, "utf8"));
  let remoteItems = all.filter((item) => typeof item.imageUrl === "string" && item.imageUrl.startsWith("https://"));
  if (LIMIT > 0) {
    remoteItems = remoteItems.slice(0, LIMIT);
  }

  console.log(
    `Lumenstock local image sync: ${remoteItems.length} remote original HD images (concurrency=${CONCURRENCY})`,
  );
  console.log(`Target folder: ${ORIGINALS_ROOT}`);

  let idx = 0;
  let downloaded = 0;
  let skipped = 0;
  let failed = 0;
  let totalBytes = 0;
  const failures = [];
  const startedAt = Date.now();

  async function worker() {
    while (true) {
      const current = idx;
      idx += 1;
      if (current >= remoteItems.length) return;
      const item = remoteItems[current];
      const dest = localPathForItem(item);

      if (existsSync(dest) && statSync(dest).size > 4000) {
        skipped += 1;
      } else {
        const res = await downloadFile(item.imageUrl, dest);
        if (res.ok) {
          downloaded += 1;
          totalBytes += res.bytes;
        } else {
          failed += 1;
          failures.push({ id: item.id, url: item.imageUrl, reason: res.reason });
        }
      }

      const done = downloaded + skipped + failed;
      if (done % 100 === 0 || done === remoteItems.length) {
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
        const mb = (totalBytes / (1024 * 1024)).toFixed(1);
        console.log(
          `[${done}/${remoteItems.length}] downloaded=${downloaded} (${mb} MB) skipped=${skipped} failed=${failed} elapsed=${elapsed}s`,
        );
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  if (failures.length > 0) {
    console.warn(`Completed with ${failures.length} failed downloads (re-run the command to retry):`);
    for (const f of failures.slice(0, 10)) {
      console.warn(`  ${f.id}: ${f.reason} (${f.url})`);
    }
  } else {
    console.log("All original HD images synced locally!");
  }
  console.log("Tip: add NEXT_PUBLIC_USE_LOCAL_IMAGES=true to .env.local to serve all 11,300 images from disk.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
