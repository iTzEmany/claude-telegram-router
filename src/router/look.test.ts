import { describe, expect, test } from "bun:test";
import { card, clock, head, ICON, notice, plain } from "./look.ts";

describe("look", () => {
  test("head escapes title and sub", () => {
    expect(head(ICON.help, "a<b", "x&y")).toBe("📖 <b>a&lt;b</b> · x&amp;y");
    expect(head(ICON.ok, "Fatto")).toBe("✅ <b>Fatto</b>");
  });
  test("card appends the body unescaped, only when present", () => {
    expect(card(ICON.costs, "Costi", "<b>1</b>", "oggi")).toBe(
      "💰 <b>Costi</b> · oggi\n<b>1</b>",
    );
    expect(card(ICON.costs, "Costi")).toBe("💰 <b>Costi</b>");
  });
  test("notice escapes subject and text", () => {
    expect(notice(ICON.warn, "/risorse", "non <riuscito>")).toBe(
      "⚠️ <b>/risorse</b>: non &lt;riuscito&gt;",
    );
  });
  test("notice escapes a hostile subject", () => {
    expect(notice(ICON.warn, "</b><i>&", "x")).toBe(
      "⚠️ <b>&lt;/b&gt;&lt;i&gt;&amp;</b>: x",
    );
  });
  test("plain strips tags, decodes the three entities, amp last (no double decode)", () => {
    expect(plain(notice(ICON.warn, "a<b>&", "&lt;x&gt;"))).toBe(
      "⚠️ a<b>&: &lt;x&gt;",
    );
    expect(plain("<b>1</b> &amp;lt; <code>&lt;</code>")).toBe("1 &lt; <");
  });
  test("clock is zero-padded local HH:MM", () => {
    expect(clock(new Date(2026, 11, 8, 9, 5).getTime())).toBe("09:05");
    expect(clock(new Date(2026, 11, 8, 0, 0).getTime())).toBe("00:00");
  });
});
