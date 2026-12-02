import { describe, expect, it, vi } from "vitest";
import type { MessageSource } from "@open-inspect/shared/types/sessions";
import type { Logger } from "../logger";
import type { ParticipantRepository } from "./participant-repository";
import { ParticipantService } from "./participant-service";
import type { ParticipantRow } from "./types";

function service(source: MessageSource, participant: Partial<ParticipantRow>) {
  const log: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => log,
  };
  return new ParticipantService({
    repository: {
      getParticipantById: () =>
        ({
          id: "p-1",
          user_id: "user-1",
          canonical_user_id: "user-1",
          ...participant,
        }) as ParticipantRow,
    } as unknown as ParticipantRepository,
    getProcessingMessageAuthor: () => ({ author_id: "p-1", source }),
    log,
    generateId: () => "id",
    resolveCurrentGitHubAccessToken: async () => null,
  });
}

describe("ParticipantService.getPromptingParticipantForPR requester", () => {
  it("names the prompting person's GitHub login for an App-authored PR to mention", async () => {
    const result = await service("web", { scm_login: "octocat" }).getPromptingParticipantForPR();

    expect(result.requestedByLogin).toBe("octocat");
    await expect(result.resolveAuth?.()).resolves.toEqual({ auth: null });
  });

  it("names nobody for a person without a GitHub login", async () => {
    const result = await service("web", { scm_login: null }).getPromptingParticipantForPR();

    expect(result.requestedByLogin).toBeNull();
  });

  it("names nobody for an automation's own prompt, which the App opens on its own behalf", async () => {
    const result = await service("automation", {
      scm_login: "octocat",
    }).getPromptingParticipantForPR();

    expect(result.requestedByLogin).toBeNull();
  });
});
