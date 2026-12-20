import { describe, expect, it } from "vitest";
import { hashInput } from "../src/hash.js";

describe("hashInput", () => {
  it("is stable across key order", () => {
    expect(hashInput({ b: 2, a: 1 })).toBe(hashInput({ a: 1, b: 2 }));
  });
});
