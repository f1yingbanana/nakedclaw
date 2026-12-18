import { expect, it } from "vitest";
import { redactSensitiveText, redactText, resolveRedactOptions } from "./redact.js";

// NakedClaw: long texts keep their redaction per pattern set (a run's trajectory redacts the
// same prompt for each recorded event). A repeat must give exactly the first answer.
it("gives a remembered long text the same redaction as its first pass", () => {
  const secret = "sk-ant-api03-" + "a".repeat(40);
  const prompt = `${"You are Alice. ".repeat(100)}Use key ${secret} for the call.`;
  const first = redactSensitiveText(prompt, { mode: "tools" });
  expect(first).not.toContain(secret);
  expect(redactSensitiveText(prompt, { mode: "tools" })).toBe(first);
  // A different long text in the same pattern set is redacted on its own.
  const other = `${prompt} Also ${secret}.`;
  expect(redactSensitiveText(other, { mode: "tools" })).not.toContain(secret);
});

it("never remembers a call that preserves source assignments", () => {
  const { patterns } = resolveRedactOptions({ mode: "tools" });
  const secret = "sk-ant-api03-" + "b".repeat(40);
  const text = `${"x".repeat(2000)} token=${secret}`;
  let calls = 0;
  const preserve = () => {
    calls += 1;
    return false;
  };
  redactText(text, patterns, { preserveSourceAssignment: preserve });
  const afterFirst = calls;
  expect(afterFirst).toBeGreaterThan(0);
  redactText(text, patterns, { preserveSourceAssignment: preserve });
  expect(calls).toBe(afterFirst * 2);
});
