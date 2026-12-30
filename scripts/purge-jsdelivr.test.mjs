import test from "node:test";
import assert from "node:assert/strict";

import { purgeableFiles, purgeJsdelivr } from "./purge-jsdelivr.mjs";

test("purges only changed map geojson/json files and dedupes paths", () => {
  assert.deepEqual(
    purgeableFiles([
      "geojson/states/goa.geojson",
      "topojson/states/goa.json",
      "state-list.json",
      "geojson/states/goa.geojson",
      "scripts/district-status.mjs",
      "README.md",
      "geojson/villages/andaman-and-nicobar-islands.geojson",
      "data/lgd-districts.csv",
    ]),
    [
      "geojson/states/goa.geojson",
      "topojson/states/goa.json",
      "state-list.json",
      "geojson/villages/andaman-and-nicobar-islands.geojson",
    ],
  );
});

test("calls jsDelivr purge for each changed file under @latest", async () => {
  const calls = [];
  const results = await purgeJsdelivr({
    files: ["geojson/states/goa.geojson", "topojson/states/goa.json", "README.md"],
    repository: "udit-001/india-maps-data",
    fetchText: async (url) => {
      calls.push(url);
      return "{}";
    },
  });

  assert.deepEqual(calls, [
    "https://purge.jsdelivr.net/gh/udit-001/india-maps-data@latest/geojson/states/goa.geojson",
    "https://purge.jsdelivr.net/gh/udit-001/india-maps-data@latest/topojson/states/goa.json",
  ]);
  assert.equal(results.length, 2);
});

test("retries a failed purge and throws if all attempts fail", async () => {
  let attempts = 0;
  await purgeJsdelivr({
    files: ["state-list.json"],
    repository: "udit-001/india-maps-data",
    retries: 3,
    retryDelayMs: 0,
    fetchText: async () => {
      attempts++;
      if (attempts < 3) throw new Error("throttled");
    },
  });
  assert.equal(attempts, 3);

  await assert.rejects(
    () =>
      purgeJsdelivr({
        files: ["state-list.json"],
        repository: "udit-001/india-maps-data",
        retries: 2,
        retryDelayMs: 0,
        fetchText: async () => {
          throw new Error("failed");
        },
      }),
    /failed/,
  );
});
