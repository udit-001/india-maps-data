import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildDistrictStatus } from "./district-status.mjs";

function fixtureRepo({ testStateDistricts, smallUtDistricts }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "district-status-"));
  fs.mkdirSync(path.join(root, "geojson", "states"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "state-list.json"),
    JSON.stringify([
      { name: "Test State", slug: "test-state" },
      { name: "Small & UT", slug: "small-ut" },
    ]),
  );
  const writeState = (slug, districts) =>
    fs.writeFileSync(
      path.join(root, "geojson", "states", `${slug}.geojson`),
      JSON.stringify({
        type: "FeatureCollection",
        features: districts.map((district) => ({
          type: "Feature",
          properties: { district },
          geometry: null,
        })),
      }),
    );
  writeState("test-state", testStateDistricts);
  writeState("small-ut", smallUtDistricts);
  return root;
}

const STATES_HTML = `<div class="state"><ul>
  <li><a href="https://igod.gov.in/sg/TS/E042/organizations">Test State</a></li>
  <li><a href="/sg/SU/E042/organizations">Small &amp; UT</a></li>
</ul></div>`;

const row = (name) =>
  `<div class="search-row module"><div class="search-title">${name}</div></div>`;

const rowLink = (name) =>
  `<div class="search-row module"><a class="search-title" href="https://example.gov.in">${name}</a></div>`;

function fakeFetch(pages) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    if (url in pages) return pages[url];
    if (url.includes("/organizations_more/")) return "";
    throw new Error(`unexpected URL in test: ${url}`);
  };
  fn.calls = calls;
  return fn;
}

const TS_URL = "https://igod.gov.in/sg/TS/E042/organizations";
const SU_URL = "https://igod.gov.in/sg/SU/E042/organizations";

test("flags count mismatch per state and uses count difference for the badge", async () => {
  const repoRoot = fixtureRepo({
    testStateDistricts: ["Alpha", "Beta"],
    smallUtDistricts: ["Gamma"],
  });
  const fetchText = fakeFetch({
    "https://igod.gov.in/sg/district/states": STATES_HTML,
    [TS_URL]: row("Alpha") + row("Beta"),
    // Continuation uses link-form search-title for an external-link district.
    ["https://igod.gov.in/sg/TS/E042/organizations_more/2/5"]: rowLink("Gamma"),
    [SU_URL]: row("Gamma"),
  });

  const { status, badge, markdown } = await buildDistrictStatus({
    fetchText,
    repoRoot,
    now: () => new Date("2026-12-30T00:00:00Z"),
  });

  assert.equal(status.overall, "outdated");
  assert.equal(status.states_total, 2);
  assert.equal(status.state_list.match, true);
  assert.equal(status.states_outdated, 1);
  assert.equal(status.repo_total_districts, 3);
  assert.equal(status.igod_total_districts, 4);
  assert.equal(status.generated_at, "2026-12-30T00:00:00.000Z");

  const ts = status.states.find((s) => s.state === "Test State");
  assert.deepEqual(
    { repo: ts.repo_count, igod: ts.igod_count, ok: ts.count_match, status: ts.status },
    { repo: 2, igod: 3, ok: false, status: "outdated" },
  );
  assert.deepEqual(ts.missing, ["Gamma"]);
  assert.deepEqual(ts.extra, []);

  const su = status.states.find((s) => s.state === "Small & UT");
  assert.equal(su.igod_count, 1);
  assert.equal(su.count_match, true);
  assert.equal(su.names_match, true);

  assert.equal(badge.color, "orange");
  assert.equal(badge.message, "outdated (1/2 states)");
  assert.match(markdown, /Out of date: 1 of 2 states/);
  assert.match(markdown, /\| Test State \| 2 \| 3 \|/);
  assert.ok(fetchText.calls.includes("https://igod.gov.in/sg/TS/E042/organizations_more/2/5"));
});

test("reports up to date when every state count matches", async () => {
  const repoRoot = fixtureRepo({
    testStateDistricts: ["Alpha", "Beta"],
    smallUtDistricts: ["Gamma"],
  });
  const fetchText = fakeFetch({
    "https://igod.gov.in/sg/district/states": STATES_HTML,
    [TS_URL]: row("Alpha") + row("Beta"),
    [SU_URL]: row("Gamma"),
  });

  const { status, badge } = await buildDistrictStatus({ fetchText, repoRoot });

  assert.equal(status.overall, "up-to-date");
  assert.equal(status.state_list.match, true);
  assert.equal(status.states_outdated, 0);
  assert.equal(status.states_with_name_differences, 0);
  assert.deepEqual(badge, {
    schemaVersion: 1,
    label: "district data",
    message: "up to date",
    color: "brightgreen",
  });
});

test("ignores case/punctuation differences in district names", async () => {
  const repoRoot = fixtureRepo({
    testStateDistricts: ["Dr. B.R. Ambedkar Konaseema"],
    smallUtDistricts: ["Gamma"],
  });
  const fetchText = fakeFetch({
    "https://igod.gov.in/sg/district/states": STATES_HTML,
    [TS_URL]: row("Dr B R Ambedkar Konaseema"),
    [SU_URL]: row("Gamma"),
  });

  const { status } = await buildDistrictStatus({ fetchText, repoRoot });
  const ts = status.states.find((s) => s.state === "Test State");
  assert.equal(ts.count_match, true);
  assert.equal(ts.names_match, true);
  assert.deepEqual(ts.missing, []);
});

test("flags a state-list mismatch even when district counts match", async () => {
  const repoRoot = fixtureRepo({
    testStateDistricts: ["Alpha", "Beta"],
    smallUtDistricts: ["Gamma"],
  });
  const EX_URL = "https://igod.gov.in/sg/EX/E042/organizations";
  const fetchText = fakeFetch({
    "https://igod.gov.in/sg/district/states": `${STATES_HTML}<a href="${EX_URL}">Extra UT</a>`,
    [TS_URL]: row("Alpha") + row("Beta"),
    [SU_URL]: row("Gamma"),
    [EX_URL]: row("Delta"),
  });

  const { status, badge } = await buildDistrictStatus({ fetchText, repoRoot });

  assert.equal(status.overall, "outdated");
  assert.deepEqual(
    {
      match: status.state_list.match,
      repo: status.state_list.repo_total,
      igod: status.state_list.igod_total,
      extra: status.state_list.extra_in_igod,
      missing: status.state_list.missing_from_igod,
    },
    { match: false, repo: 2, igod: 3, extra: ["Extra UT"], missing: [] },
  );
  assert.equal(status.states_outdated, 0);
  assert.equal(badge.message, "state list outdated");
  assert.equal(badge.color, "orange");
});

test("marks a state outdated when only district names differ", async () => {
  const repoRoot = fixtureRepo({
    testStateDistricts: ["Alpha", "Beta"],
    smallUtDistricts: ["Gamma"],
  });
  const fetchText = fakeFetch({
    "https://igod.gov.in/sg/district/states": STATES_HTML,
    [TS_URL]: row("Alpha") + row("Gamma"),
    [SU_URL]: row("Gamma"),
  });

  const { status, badge, markdown } = await buildDistrictStatus({ fetchText, repoRoot });

  assert.equal(status.overall, "outdated");
  assert.equal(status.states_outdated, 1);
  assert.equal(status.states_count_outdated, 0);
  assert.equal(status.states_name_only_outdated, 1);
  assert.equal(badge.message, "outdated (1/2 states)");
  assert.match(markdown, /Old district names/);
});
