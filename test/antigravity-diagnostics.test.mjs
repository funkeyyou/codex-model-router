import { test } from "node:test";
import assert from "node:assert/strict";
import { antigravityFailureKind } from "../src/antigravity-cli.mjs";

test("Antigravity failure classifications distinguish timeout, process exit, ACP errors and validation", () => {
  const cases = [
    [Error("Antigravity CLI session ended"), { stage: "prompt", abortReason: "timeout" }, "turn_timeout"],
    [Error("Antigravity CLI session ended"), { stage: "prompt", abortReason: "local_tool" }, "local_tool_attempt"],
    [Error("Antigravity CLI session ended"), { stage: "prompt", abortReason: "response_limit" }, "response_too_large"],
    [Error("Antigravity CLI session ended"), { stage: "prompt", closeReason: "process_exit" }, "acp_process_exit"],
    [Error("Antigravity CLI session ended"), { stage: "prompt", closeReason: "invalid_json" }, "acp_invalid_json"],
    [Error("Antigravity CLI session ended"), { stage: "prompt", closeReason: "buffer_limit" }, "acp_buffer_limit"],
    [Error("RESOURCE_EXHAUSTED (code 429)"), { stage: "prompt" }, "rate_limited"],
    [Error("UNAUTHENTICATED (code 401)"), { stage: "prompt" }, "auth_required"],
    [Error("PERMISSION_DENIED (code 403)"), { stage: "prompt" }, "permission_denied"],
    [Error("PERMISSION_DENIED (code 403): LOCATION_NOT_ELIGIBLE"), { stage: "prompt" }, "location_not_supported"],
    [Error("blocked by policy"), { stage: "prompt" }, "policy_rejected"],
    [Error("generating and executing: serializing trajectory: no messages fit within the context token budget"), { stage: "prompt" }, "context_length_exceeded"],
    [Error("generating and executing: serializing trajectory: maxMessageTokens must be positive, got 0"), { stage: "prompt" }, "context_length_exceeded"],
    [Error("Antigravity turn ended early"), { stage: "stop_reason" }, "early_stop"],
    [new SyntaxError("secret response bytes"), { stage: "parse_response" }, "invalid_response_json"],
    [new SyntaxError('Unexpected token in model text: "SAFETY code 429"'), { stage: "parse_response" }, "invalid_response_json"],
    [Error("Invalid Antigravity response format"), { stage: "parse_response" }, "invalid_response_format"],
    [Error("Antigravity response changed during streaming"), { stage: "stream_consistency" }, "stream_changed"],
    [Error("Antigravity CLI request failed"), { stage: "prompt" }, "acp_request_failed"],
  ];
  for (const [error, context, kind] of cases) assert.equal(antigravityFailureKind(error, context), kind);
});

test("untrusted ACP error text never appears in diagnostic category", () => {
  const secret = "TOKEN=user-private-message";
  assert.equal(antigravityFailureKind(Error(secret), { stage: "prompt" }), "acp_request_failed");
  assert.equal(antigravityFailureKind(Error(secret), { stage: "initialize" }), "unexpected_failure");
});
