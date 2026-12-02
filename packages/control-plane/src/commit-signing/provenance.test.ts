import { describe, expect, it } from "vitest";

import {
  buildExpectedProvenance,
  checkCommitProvenance,
  expectedTrailers,
  parseSigningPayload,
  parseTrailers,
  resolveProvenanceTrailerMode,
  resolveRequester,
  type ExpectedProvenance,
} from "./provenance";

const EXPECTED: ExpectedProvenance = {
  requestedBy: "teleport:alice",
  session: "session-1",
  sandboxes: ["beams/beam-uuid-1", "beams/sandbox-1"],
};

const TRAILERS = [
  "Requested-by: teleport:alice",
  "Open-Inspect-Session: session-1",
  "Open-Inspect-Sandbox: beams/beam-uuid-1",
].join("\n");

const HEADERS = [
  "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  "parent 1111111111111111111111111111111111111111",
  "author Alice <alice@example.com> 1700000000 +0000",
  "committer Open Inspect <open-inspect@example.com> 1700000000 +0000",
].join("\n");

const MERGE_HEADERS = [
  "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  "parent 1111111111111111111111111111111111111111",
  "parent 2222222222222222222222222222222222222222",
  "author Open Inspect <open-inspect@example.com> 1700000000 +0000",
  "committer Open Inspect <open-inspect@example.com> 1700000000 +0000",
  "mergetag object 2222222222222222222222222222222222222222",
  " type commit",
  " tag v1",
  " ",
  " signed release",
].join("\n");

function commit(message: string, headers = HEADERS): Uint8Array {
  return new TextEncoder().encode(`${headers}\n\n${message}`);
}

describe("resolveProvenanceTrailerMode", () => {
  it("defaults to off and fails closed on unknown values", () => {
    expect(resolveProvenanceTrailerMode(undefined)).toBe("off");
    expect(resolveProvenanceTrailerMode("")).toBe("off");
    expect(resolveProvenanceTrailerMode(" Off ")).toBe("off");
    expect(resolveProvenanceTrailerMode("required")).toBe("required");
    expect(resolveProvenanceTrailerMode("REQUIRED")).toBe("required");
    expect(resolveProvenanceTrailerMode("requird")).toBe("required");
  });
});

describe("resolveRequester", () => {
  it("prefers Teleport, then GitHub, then the Open-Inspect user id", () => {
    const teleport = { provider: "teleport", providerUserId: "tp-1", providerLogin: "alice" };
    const github = { provider: "github", providerUserId: "42", providerLogin: "alice-gh" };
    expect(resolveRequester({ userId: "u1", identities: [github, teleport] })).toBe(
      "teleport:alice"
    );
    expect(
      resolveRequester({ userId: "u1", identities: [{ ...teleport, providerLogin: null }] })
    ).toBe("teleport:tp-1");
    expect(resolveRequester({ userId: "u1", identities: [github] })).toBe("github:alice-gh");
    expect(resolveRequester({ userId: "u1", identities: [] })).toBe("open-inspect:u1");
  });
});

describe("buildExpectedProvenance", () => {
  const owner = {
    userId: "u1",
    identities: [{ provider: "teleport", providerUserId: "tp-1", providerLogin: "alice" }],
  };

  it("prefers the provider object id and still accepts the Open-Inspect sandbox id", () => {
    const expected = buildExpectedProvenance({
      sessionId: "session-1",
      owner,
      sandboxProvider: "beams",
      sandboxId: "sandbox-1",
      providerObjectId: "beam-uuid-1",
    });
    expect(expected).toEqual(EXPECTED);
    expect(expectedTrailers(expected!)).toEqual([
      { key: "Requested-by", value: "teleport:alice" },
      { key: "Open-Inspect-Session", value: "session-1" },
      { key: "Open-Inspect-Sandbox", value: "beams/beam-uuid-1" },
    ]);
  });

  it("falls back to the sandbox id before the spawn records a provider object id", () => {
    expect(
      buildExpectedProvenance({
        sessionId: "session-1",
        owner,
        sandboxProvider: "beams",
        sandboxId: "sandbox-1",
        providerObjectId: null,
      })?.sandboxes
    ).toEqual(["beams/sandbox-1"]);
  });

  it("cannot attest without an owner, a sandbox, or with an unsafe value", () => {
    const base = {
      sessionId: "session-1",
      owner,
      sandboxProvider: "beams",
      sandboxId: "sandbox-1",
      providerObjectId: "beam-uuid-1",
    };
    expect(buildExpectedProvenance({ ...base, owner: null })).toBeNull();
    expect(
      buildExpectedProvenance({ ...base, sandboxId: null, providerObjectId: null })
    ).toBeNull();
    expect(
      buildExpectedProvenance({
        ...base,
        owner: {
          userId: "u1",
          identities: [
            { provider: "teleport", providerUserId: "x", providerLogin: "alice\nRequested-by: x" },
          ],
        },
      })
    ).toBeNull();
  });
});

describe("parseSigningPayload", () => {
  it("splits headers from the message, including multi-line headers", () => {
    expect(parseSigningPayload(commit("subject\n", MERGE_HEADERS))).toEqual({
      kind: "commit",
      message: "subject\n",
    });
  });

  it("identifies tags and rejects non-UTF-8 or headerless payloads", () => {
    const tag = new TextEncoder().encode(
      "object 1111111111111111111111111111111111111111\ntype commit\ntag v1\n\nrelease\n"
    );
    expect(parseSigningPayload(tag)?.kind).toBe("other");
    expect(parseSigningPayload(new Uint8Array([0, 1, 2, 255, 10]))).toBeNull();
    expect(parseSigningPayload(new TextEncoder().encode("tree abc\n"))).toBeNull();
  });
});

describe("parseTrailers", () => {
  it("parses the final paragraph", () => {
    expect(parseTrailers(`subject\n\nbody\n\n${TRAILERS}\n`)).toEqual([
      { key: "Requested-by", value: "teleport:alice" },
      { key: "Open-Inspect-Session", value: "session-1" },
      { key: "Open-Inspect-Sandbox", value: "beams/beam-uuid-1" },
    ]);
  });

  it("never treats the subject paragraph as trailers", () => {
    expect(parseTrailers("Requested-by: teleport:alice\n")).toEqual([]);
    expect(parseTrailers(`subject\n${TRAILERS}\n`)).toEqual([]);
  });

  it("ignores trailer-like lines outside the final paragraph", () => {
    expect(parseTrailers(`subject\n\n${TRAILERS}\n\nmore prose\n`)).toEqual([]);
  });

  it("unfolds continuation lines", () => {
    expect(parseTrailers("subject\n\nNote: first\n  second\n")).toEqual([
      { key: "Note", value: "first second" },
    ]);
  });

  it("follows git's 25% rule for mixed paragraphs", () => {
    const mixed = `subject\n\nprose one\nprose two\n${TRAILERS}\n`;
    expect(parseTrailers(mixed)).toEqual([]);
    const withSignoff = `subject\n\nprose one\n${TRAILERS}\nSigned-off-by: A <a@example.com>\n`;
    expect(parseTrailers(withSignoff)).toHaveLength(4);
    const cherryPicked = `subject\n\n${TRAILERS}\n(cherry picked from commit abc)\n`;
    expect(parseTrailers(cherryPicked)).toHaveLength(3);
  });
});

describe("checkCommitProvenance", () => {
  it("accepts a commit carrying the session's trailers", () => {
    expect(checkCommitProvenance(commit(`Fix bug\n\nDetails.\n\n${TRAILERS}\n`), EXPECTED)).toEqual(
      { ok: true }
    );
  });

  it("accepts keys case-insensitively alongside other trailers", () => {
    // Every expected value is lowercase already, so this lowercases only the keys.
    const message = `Fix bug\n\nCo-authored-by: Bob <bob@example.com>\n${TRAILERS.toLowerCase()}\n`;
    expect(checkCommitProvenance(commit(message), EXPECTED)).toEqual({ ok: true });
  });

  it("accepts a merge commit stamped by the hook", () => {
    expect(
      checkCommitProvenance(
        commit(`Merge branch 'feature'\n\n${TRAILERS}\n`, MERGE_HEADERS),
        EXPECTED
      )
    ).toEqual({ ok: true });
  });

  it("accepts a rewritten commit re-stamped with the current sandbox", () => {
    // A rebase or amend in a later sandbox re-creates the commit; the hook
    // replaces the old sandbox trailer, so only the current one is present.
    const rewritten = `Original subject\n\nOriginal body.\n\nRequested-by: teleport:alice\nOpen-Inspect-Session: session-1\nOpen-Inspect-Sandbox: beams/sandbox-1\n`;
    expect(checkCommitProvenance(commit(rewritten), EXPECTED)).toEqual({ ok: true });
  });

  it("refuses a commit with no trailers", () => {
    expect(checkCommitProvenance(commit("Fix bug\n"), EXPECTED)).toEqual({
      ok: false,
      reason: "missing Requested-by trailer",
    });
  });

  it("refuses a commit missing one trailer", () => {
    const message = "Fix bug\n\nRequested-by: teleport:alice\nOpen-Inspect-Session: session-1\n";
    expect(checkCommitProvenance(commit(message), EXPECTED)).toEqual({
      ok: false,
      reason: "missing Open-Inspect-Sandbox trailer",
    });
  });

  it("refuses the wrong owner", () => {
    const message = `Fix bug\n\n${TRAILERS.replace("teleport:alice", "teleport:mallory")}\n`;
    expect(checkCommitProvenance(commit(message), EXPECTED)).toEqual({
      ok: false,
      reason: "Requested-by trailer does not match this session (expected teleport:alice)",
    });
  });

  it("refuses the wrong session", () => {
    const message = `Fix bug\n\n${TRAILERS.replace("session-1", "session-2")}\n`;
    expect(checkCommitProvenance(commit(message), EXPECTED)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Open-Inspect-Session"),
    });
  });

  it("refuses the wrong sandbox, including an earlier sandbox of the same session", () => {
    const message = `Fix bug\n\n${TRAILERS.replace("beam-uuid-1", "beam-uuid-0")}\n`;
    expect(checkCommitProvenance(commit(message), EXPECTED)).toEqual({
      ok: false,
      reason:
        "Open-Inspect-Sandbox trailer does not match this session (expected beams/beam-uuid-1)",
    });
  });

  it("refuses duplicated trailers even when one matches", () => {
    const message = `Fix bug\n\n${TRAILERS}\nRequested-by: teleport:mallory\n`;
    expect(checkCommitProvenance(commit(message), EXPECTED)).toEqual({
      ok: false,
      reason: "more than one Requested-by trailer",
    });
  });

  it("refuses trailers hidden in the subject or a middle paragraph", () => {
    expect(checkCommitProvenance(commit(`Fix bug\n${TRAILERS}\n`), EXPECTED).ok).toBe(false);
    expect(
      checkCommitProvenance(commit(`Fix bug\n\n${TRAILERS}\n\nTrailing prose.\n`), EXPECTED).ok
    ).toBe(false);
  });

  it("refuses tags and non-Git payloads", () => {
    const tag = new TextEncoder().encode(
      `object 1111111111111111111111111111111111111111\ntype commit\ntag v1\n\nrelease\n\n${TRAILERS}\n`
    );
    expect(checkCommitProvenance(tag, EXPECTED)).toEqual({
      ok: false,
      reason: "only commits can be signed while provenance is required",
    });
    expect(checkCommitProvenance(new Uint8Array([0, 1, 2, 255, 10]), EXPECTED)).toEqual({
      ok: false,
      reason: "payload is not a UTF-8 Git object",
    });
  });
});
