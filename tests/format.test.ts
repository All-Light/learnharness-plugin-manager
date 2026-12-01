import { test } from "node:test";
import assert from "node:assert/strict";
import { formatCount } from "../src/main.ts";

test("download counts are shown compactly", () => {
  assert.equal(formatCount(0), "0");
  assert.equal(formatCount(950), "950");
  assert.equal(formatCount(1000), "1k");
  assert.equal(formatCount(1234), "1.2k");
  assert.equal(formatCount(25_300), "25k");
  assert.equal(formatCount(1_200_000), "1.2M");
});
