import { afterEach, expect, spyOn, test } from "bun:test";
import {
  addSecret,
  errCode,
  errorFields,
  log,
  recentErrors,
  redact,
  resetErrors,
  resetSecrets,
} from "./log.ts";

const TOKEN = `123456789:${"A".repeat(35)}`;
afterEach(resetSecrets);

test("redact", () => {
  addSecret("s3cret-value");
  expect(redact("x s3cret-value y")).toBe("x [REDACTED] y");
  expect(redact(`t ${TOKEN}`)).toBe("t [REDACTED]");
  expect(redact(`https://api.telegram.org/bot${TOKEN}/getMe`)).toBe(
    "https://api.telegram.org/bot[REDACTED]/getMe",
  );
});

test("log", () => {
  const spy = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    log("evt", { a: 1, b: "v w", t: TOKEN, u: undefined });
    const out = String(spy.mock.calls[0]?.[0]);
    expect(out.endsWith("\n") && out.indexOf("\n") === out.length - 1).toBe(
      true,
    );
    expect(out).toContain("evt");
    expect(out).toContain('b="v w"');
    expect(out).not.toContain(TOKEN);
  } finally {
    spy.mockRestore();
  }
  expect(errorFields(new Error(`fail ${TOKEN}`)).error).not.toContain(TOKEN);
  expect(errorFields("x".repeat(500)).error).toHaveLength(300);
});

test("errorFields never throws", () => {
  expect(errorFields(Object.create(null)).error).toBe("unprintable error");
  expect(
    errorFields({
      toString() {
        throw new Error("x");
      },
    }).error,
  ).toBe("unprintable error");
  expect(errorFields(42).error).toBe("42");
});

test("errorFields redacts before truncating", () => {
  const e = errorFields(new Error(`${"x".repeat(280)}${TOKEN}`)).error;
  expect(e).not.toContain("AAAAAAAAAA");
  expect(e.length).toBeLessThanOrEqual(300);
});

test("log injection", () => {
  const spy = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    log("ev\nfake", {
      "k\nj": "v",
      c: "\x1b[31m",
      u: undefined,
      e: "",
      eq: "a=b",
    });
    const out = String(spy.mock.calls[0]?.[0]);
    expect(out.indexOf("\n")).toBe(out.length - 1);
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("u=");
    expect(out).toContain('e=""');
    expect(out).toContain('eq="a=b"');
  } finally {
    spy.mockRestore();
  }
});

test("redact variants", () => {
  expect(redact(`${TOKEN} and 987654321:${"Z".repeat(35)}`)).toBe(
    "[REDACTED] and [REDACTED]",
  );
  expect(redact(`1234567:${"Q".repeat(35)}`)).toBe("[REDACTED]");
  expect(redact(`bot123456789%3A${"A".repeat(35)}/x`)).toBe("bot[REDACTED]/x");
  addSecret("a");
  expect(redact("banana")).toBe("banana");
  addSecret(TOKEN);
  expect(redact(`k=${"A".repeat(35)}`)).toBe("k=[REDACTED]");
  expect(redact(encodeURIComponent(TOKEN))).toBe("[REDACTED]");
  resetSecrets();
  expect(redact(`k=${"A".repeat(35)}`)).toBe(`k=${"A".repeat(35)}`);
});

test("error ring keeps the last 10 *_error event names", () => {
  const spy = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    resetErrors();
    for (let i = 0; i < 12; i++) log(`x${i}_error`, { error: "secret text" });
    log("fine", {});
    const r = recentErrors();
    expect(r.map((e) => e.event)).toEqual(
      Array.from({ length: 10 }, (_, i) => `x${i + 2}_error`),
    );
    expect(Object.keys(r[0] ?? {}).sort()).toEqual(["event", "ts"]);
  } finally {
    spy.mockRestore();
    resetErrors();
  }
});

test("errCode", () => {
  expect(errCode(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe(
    "ENOENT",
  );
  expect(errCode("boom")).toBeUndefined();
  expect(errCode(null)).toBeUndefined();
  expect(errCode({ message: "m" })).toBeUndefined();
});
