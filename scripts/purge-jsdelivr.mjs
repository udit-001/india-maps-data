#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const PURGEABLE = /^(?:geojson|topojson)\/.*\.(?:geojson|json)$|^state-list\.json$/;

const defaultFetchText = async (url) => {
  const res = await fetch(url, {
    headers: { "User-Agent": "india-maps-data-purge/1.0" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.text();
};

export function purgeableFiles(files) {
  return [...new Set(files)].filter((f) => PURGEABLE.test(f));
}

export async function purgeJsdelivr({
  files,
  repository,
  fetchText = defaultFetchText,
  retries = 3,
  retryDelayMs = 2_000,
}) {
  const results = [];
  for (const file of purgeableFiles(files)) {
    const url = `https://purge.jsdelivr.net/gh/${repository}@latest/${file}`;
    let lastError;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        await fetchText(url);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
      }
    }
    if (lastError) throw lastError;
    results.push({ file, url });
  }
  return results;
}

async function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const repository = arg("--repository");
  const before = arg("--before");
  const after = arg("--after");
  if (!repository || !after) {
    console.error("usage: purge-jsdelivr.mjs --repository owner/repo --before SHA --after SHA");
    process.exit(2);
  }
  if (!before || /^0+$/.test(before)) {
    console.log("No usable before SHA; skipping purge");
    return;
  }
  const changed = execFileSync("git", ["diff", "--name-only", before, after], {
    encoding: "utf8",
  })
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const results = await purgeJsdelivr({ files: changed, repository });
  if (!results.length) {
    console.log("No map JSON files changed; skipping purge");
    return;
  }
  for (const { file, url } of results) console.log(`Purged ${file} -> ${url}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
