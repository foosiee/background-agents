import { describe, expect, it } from "vitest";
import { isCommitSigningEnabled } from "./flag";

describe("isCommitSigningEnabled", () => {
  it("leaves signing to the Settings key when unset or empty", () => {
    expect(isCommitSigningEnabled(undefined)).toBe(true);
    expect(isCommitSigningEnabled("")).toBe(true);
    expect(isCommitSigningEnabled("  ")).toBe(true);
  });

  it("accepts the usual spellings of on", () => {
    for (const value of ["true", "TRUE", "on", "1", " true "]) {
      expect(isCommitSigningEnabled(value)).toBe(true);
    }
  });

  it("turns signing off for false, and fails closed on anything else", () => {
    for (const value of ["false", "off", "0", "no", "disabled", "ture"]) {
      expect(isCommitSigningEnabled(value)).toBe(false);
    }
  });
});
