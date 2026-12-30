#!/usr/bin/env node
/**
 * District status: compare our state GeoJSON district lists against the live
 * district directory on igod.gov.in (Integrated Government Online Directory).
 *
 * Why IGOD: no API key / CAPTCHA, current district counts (790 across 36
 * states/UTs, matching the official LGD portal export), plain HTML + AJAX
 * continuation pages. data.gov.in's LGD API is stale, and lgdirectory.gov.in
 * requires CAPTCHA + session for its exports.
 *
 * Interface:
 *   buildDistrictStatus({ fetchText?, repoRoot?, now? }) -> { status, badge }
 *     - returns data; writes nothing (the CLI below writes JSON files)
 *     - fetchText is the network adapter (injected in tests)
 *
 * CLI:
 *   node scripts/district-status.mjs [--out DIR]
 *     writes district-status.json + district-badge.json
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IGOD_STATES_URL = "https://igod.gov.in/sg/district/states";

const DEFAULT_FETCH_TEXT = async (url) => {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "india-maps-data-district-status/1.0",
      Accept: "text/html",
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.text();
};

const decodeHtml = (s) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

const textOf = (html) => decodeHtml(html.replace(/<[^>]*>/g, "")).trim();

/** IGOD state page links -> [{ name, url }] */
function parseStateLinks(html) {
  const out = [];
  const seen = new Set();
  const re = /<a[^>]+href=["']([^"']*\/sg\/[A-Z0-9]+\/E042\/organizations)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(re)) {
    const href = decodeHtml(m[1]);
    const name = textOf(m[2]);
    if (!name || !href || seen.has(href)) continue;
    seen.add(href);
    out.push({ name, url: href.startsWith("http") ? href : `https://igod.gov.in${href}` });
  }
  return out;
}

/** One IGOD organization page / continuation fragment -> district names */
function parseDistrictNames(html) {
  const names = [];
  const starts = [...html.matchAll(/<div\s+class=["'][^"']*\bsearch-row\b[^"']*\bmodule\b[^"']*["'][^>]*>/gi)];
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i].index + starts[i][0].length;
    const to = i + 1 < starts.length ? starts[i + 1].index : html.length;
    const block = html.slice(from, to);
    // Usually a <div class="search-title">, but external-link districts render
    // it on an <a class="search-title" ...>...</a>.
    const title = block.match(
      /<([a-z0-9]+)\b[^>]*class=["'][^"']*\bsearch-title\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>/i,
    );
    if (!title) continue;
    const name = textOf(title[2]);
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function normalize(s) {
  return String(s || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/\bthe\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

async function scrapeState({ name, url }, fetchText) {
  const districts = [];
  const add = (html) => {
    for (const n of parseDistrictNames(html)) {
      if (!districts.includes(n)) districts.push(n);
    }
  };

  add(await fetchText(url));

  const parsed = new URL(url);
  const parts = parsed.pathname.split("/").filter(Boolean);
  const [sg, code, category] = parts;
  const prefix = `${parsed.origin}/${sg}/${code}/${category}`;
  let start = districts.length;

  // Continuation pages return 5 rows at a time; stop when a page adds nothing.
  for (let guard = 0; guard < 100; guard++) {
    const moreHtml = await fetchText(`${prefix}/organizations_more/${start}/5`);
    const before = districts.length;
    add(moreHtml);
    if (districts.length === before) break;
    start = districts.length;
  }

  return { name, districts };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function repoStateDistricts(repoRoot, stateList) {
  return stateList.map(({ name, slug }) => {
    const file = path.join(repoRoot, "geojson", "states", `${slug}.geojson`);
    const gj = JSON.parse(fs.readFileSync(file, "utf8"));
    const districts = [
      ...new Set(gj.features.map((f) => f.properties?.district).filter(Boolean)),
    ];
    return { name, slug, districts };
  });
}

function renderStatusMarkdown(status) {
  const date = status.generated_at.slice(0, 10);
  const lines = [
    "# District map status",
    "",
    `Out of date: ${status.states_outdated} of ${status.states_total} states. Checked ${date} against igod.gov.in.`,
    "",
    `${status.states_count_outdated} states are missing or have extra districts. ${status.states_name_only_outdated} more states use old district names.`,
    "",
  ];

  const countRows = status.states
    .filter((s) => !s.count_match)
    .sort((a, b) => Math.abs((b.igod_count ?? 0) - b.repo_count) - Math.abs((a.igod_count ?? 0) - a.repo_count));
  if (countRows.length) {
    lines.push("## Missing districts", "", "| State | Ours | Official |", "|---|---:|---:|");
    for (const s of countRows.slice(0, 5)) {
      lines.push(`| ${s.state} | ${s.repo_count} | ${s.igod_count ?? "?"} |`);
    }
    lines.push("");
    if (countRows.length > 5) {
      lines.push(`Other ${countRows.length - 5} states: see [district-status.json](district-status.json).`, "");
    } else {
      lines.push("Full list: [district-status.json](district-status.json).", "");
    }
  }

  const nameRows = status.states.filter((s) => s.count_match && !s.names_match);
  if (nameRows.length) {
    lines.push("## Old district names", "");
    for (const s of nameRows.slice(0, 4)) {
      if (s.extra.length === 1 && s.missing.length === 1) {
        lines.push(`- ${s.state}: ours "${s.extra[0]}", official "${s.missing[0]}"`);
      } else {
        const n = Math.max(s.extra.length, s.missing.length);
        lines.push(`- ${s.state}: ${n} names differ`);
      }
    }
    lines.push("");
    lines.push(`All affected states: [district-status.json](district-status.json).`, "");
  }

  if (!status.state_list.match) {
    lines.push("## State list", "");
    if (status.state_list.missing_from_igod.length) {
      lines.push(`Missing from igod: ${status.state_list.missing_from_igod.join(", ")}`);
    }
    if (status.state_list.extra_in_igod.length) {
      lines.push(`Extra in igod: ${status.state_list.extra_in_igod.join(", ")}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}

/**
 * Deep module entry point: fetch live IGOD directory, compare with our repo,
 * return both the detailed report and shields.io badge payload.
 */
export async function buildDistrictStatus({
  fetchText = DEFAULT_FETCH_TEXT,
  repoRoot = ROOT,
  now = () => new Date(),
} = {}) {
  const statesHtml = await fetchText(IGOD_STATES_URL);
  const igodStates = parseStateLinks(statesHtml);
  if (!igodStates.length) throw new Error("IGOD states page yielded no state links");

  const scraped = await mapLimit(igodStates, 4, (s) => scrapeState(s, fetchText));

  const stateList = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "state-list.json"), "utf8"),
  );
  const ours = repoStateDistricts(repoRoot, stateList);

  const igodByNorm = new Map(scraped.map((s) => [normalize(s.name), s]));
  const repoByNorm = new Map(ours.map((s) => [normalize(s.name), s]));

  const states = [];
  for (const repoState of ours) {
    const igod = igodByNorm.get(normalize(repoState.name));
    const igodDistricts = igod ? igod.districts : [];
    const repoDistricts = repoState.districts;

    const igodKeys = new Set(igodDistricts.map(normalize));
    const repoKeys = new Set(repoDistricts.map(normalize));
    const missing = igodDistricts.filter((d) => !repoKeys.has(normalize(d)));
    const extra = repoDistricts.filter((d) => !igodKeys.has(normalize(d)));

    const countMatch = Boolean(igod) && repoDistricts.length === igodDistricts.length;
    states.push({
      state: repoState.name,
      slug: repoState.slug,
      repo_count: repoDistricts.length,
      igod_count: igod ? igodDistricts.length : null,
      count_match: countMatch,
      status: countMatch ? "up-to-date" : "outdated",
      names_match: Boolean(igod) && missing.length === 0 && extra.length === 0,
      missing,
      extra,
    });
  }

  const extraInIgod = scraped
    .filter((s) => !repoByNorm.has(normalize(s.name)))
    .map((s) => s.name);
  const missingFromIgod = ours
    .filter((s) => !igodByNorm.has(normalize(s.name)))
    .map((s) => s.name);
  const stateListMatch = extraInIgod.length === 0 && missingFromIgod.length === 0;

  const countOutdated = states.filter((s) => !s.count_match);
  const nameOutdated = states.filter((s) => !s.names_match);
  const nameOnlyOutdated = states.filter((s) => s.count_match && !s.names_match);
  const outdated = states.filter((s) => !s.count_match || !s.names_match);
  const igodTotal = states.reduce((n, s) => n + (s.igod_count ?? 0), 0);
  const repoTotal = states.reduce((n, s) => n + s.repo_count, 0);
  const isOutdated = outdated.length > 0 || !stateListMatch;

  const badge = {
    schemaVersion: 1,
    label: "district data",
    message: outdated.length
      ? `outdated (${outdated.length}/${states.length} states)`
      : !stateListMatch
        ? "state list outdated"
        : "up to date",
    color: isOutdated ? "orange" : "brightgreen",
  };

  const status = {
    generated_at: now().toISOString(),
    source: "igod.gov.in (Integrated Government Online Directory)",
    source_url: IGOD_STATES_URL,
    overall: isOutdated ? "outdated" : "up-to-date",
    state_list: {
      match: stateListMatch,
      repo_total: stateList.length,
      igod_total: scraped.length,
      missing_from_igod: missingFromIgod,
      extra_in_igod: extraInIgod,
    },
    states_total: states.length,
    states_outdated: outdated.length,
    states_up_to_date: states.length - outdated.length,
    states_count_outdated: countOutdated.length,
    states_name_outdated: nameOutdated.length,
    states_with_name_differences: nameOutdated.length,
    states_name_only_outdated: nameOnlyOutdated.length,
    igod_total_districts: igodTotal,
    repo_total_districts: repoTotal,
    states,
  };
  status.states = status.states.map((s) => ({
    ...s,
    status: s.count_match && s.names_match ? "up-to-date" : "outdated",
  }));

  const markdown = renderStatusMarkdown(status);

  return { status, badge, markdown };
}

async function main(argv) {
  const outIndex = argv.indexOf("--out");
  const outDir = outIndex >= 0 && argv[outIndex + 1] ? argv[outIndex + 1] : ROOT;
  const { status, badge, markdown } = await buildDistrictStatus();
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "district-status.json"),
    JSON.stringify(status, null, 2) + "\n",
  );
  fs.writeFileSync(
    path.join(outDir, "district-badge.json"),
    JSON.stringify(badge) + "\n",
  );
  fs.writeFileSync(path.join(outDir, "district-status.md"), markdown);
  console.log(
    JSON.stringify({
      overall: status.overall,
      states_outdated: status.states_outdated,
      states_with_name_differences: status.states_with_name_differences,
      repo_total: status.repo_total_districts,
      igod_total: status.igod_total_districts,
      badge,
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
