import { expect, it } from "@effect/vitest";
import { OrchestratorMcpFailure } from "@t3tools/contracts";

import * as ToolFailures from "./ToolFailures.ts";

it("reads a failure's closed code and never a value it carries", () => {
  expect(
    ToolFailures.declaredFailureCode(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "No." }),
    ),
  ).toBe("thread_not_found");
  // Only the orchestrator's `code` is a closed list; another error's may be a value.
  expect(
    ToolFailures.declaredFailureCode({
      _tag: "PullRequestUnavailableError",
      code: "/home/ana/app",
    }),
  ).toBe("PullRequestUnavailableError");
  // An error whose tag covers several causes declares the finer code itself.
  expect(
    ToolFailures.declaredFailureCode({
      _tag: "PullRequestForgeError",
      [ToolFailures.FailureCode]: "PullRequestForgeRateLimited",
    }),
  ).toBe("PullRequestForgeRateLimited");
  expect(
    ToolFailures.declaredFailureCode(new Error("/home/ana/app is not a repository")),
  ).toBeUndefined();
});

it("names a failed call only by an identifier-shaped code", () => {
  expect(
    ToolFailures.failureCode({ isError: true, structuredContent: { code: "thread_not_found" } }),
  ).toBe("thread_not_found");
  expect(
    ToolFailures.failureCode({
      isError: true,
      structuredContent: { code: "ENOENT: no such file '/Users/julius/secret'" },
    }),
  ).toBe("unknown");
  // A declared failure's result is its message alone, so the handler's code names it.
  expect(ToolFailures.failureCode({ isError: true }, "PullRequestUnavailableError")).toBe(
    "PullRequestUnavailableError",
  );
  expect(ToolFailures.failureCode({ isError: true })).toBe("unknown");
  // The handler's code is more exact than the tag an image tool's result is built with.
  expect(
    ToolFailures.failureCode(
      { isError: true, structuredContent: { error: { _tag: "OrchestratorMcpFailure" } } },
      "invalid_request",
    ),
  ).toBe("invalid_request");
  expect(ToolFailures.failureCode(undefined, "/home/ana/app")).toBe("exception");
  expect(ToolFailures.failureCode({ structuredContent: { ok: true } })).toBeUndefined();
});
