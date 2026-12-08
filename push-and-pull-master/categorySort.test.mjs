import assert from "node:assert/strict";
import test from "node:test";
import { sortCategories, sortCategoryText } from "./categorySort.mjs";

test("sorts category labels case-insensitively without changing the source", () => {
  const categories = ["zeta", "Alpha", "beta"];
  assert.deepEqual(sortCategories(categories), ["Alpha", "beta", "zeta"]);
  assert.deepEqual(categories, ["zeta", "Alpha", "beta"]);
});

test("sorts category options by their displayed label and preserves values", () => {
  const options = [["z", "zeta"], ["a", "Alpha"]];
  assert.deepEqual(sortCategories(options, ([, label]) => label), [
    ["a", "Alpha"],
    ["z", "zeta"],
  ]);
  assert.deepEqual(options, [["z", "zeta"], ["a", "Alpha"]]);
});

test("sorts comma-separated category labels without changing their values", () => {
  assert.equal(sortCategoryText("zeta, Alpha, beta"), "Alpha, beta, zeta");
});
