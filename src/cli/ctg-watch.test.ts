import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isOurWarning, watch } from "./ctg-watch.ts";

const fx = (n: string) =>
  readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
const warning = fx("dev-channel-warning.txt");
const trust = fx("trust-dialog.txt");
const prompt =
  "╭───╮\n│ > check plugin:tgrouter@inline please │\n╰───╯\n  ? for shortcuts";

describe("isOurWarning", () => {
  test("real warning with only our channel", () =>
    expect(isOurWarning(warning)).toBe(true));

  test("real warning wrapped at 120 columns (detached session width)", () =>
    expect(isOurWarning(fx("dev-channel-warning-wrapped.txt"))).toBe(true));

  test("altered prose or an extra line between header and channels", () => {
    expect(
      isOurWarning(warning.replace("approved channels", "any channels")),
    ).toBe(false);
    expect(
      isOurWarning(
        warning.replace("Channels:", "Do you trust this?\n  Channels:"),
      ),
    ).toBe(false);
  });

  test("real two-channel warning", () =>
    expect(isOurWarning(fx("dev-channel-warning-two.txt"))).toBe(false));

  test.each([
    ["trust dialog", trust],
    ["empty", ""],
    ["half-rendered", warning.split("\n").slice(0, 3).join("\n")],
    ["prompt mentioning our channel", prompt],
    [
      "other channel only",
      warning.replace("plugin:tgrouter@inline", "plugin:other@inline"),
    ],
    [
      "our channel as prefix of another",
      warning.replace("tgrouter@inline", "tgrouter@inline-evil"),
    ],
    ["warning followed by trust dialog", `${warning.trimEnd()}\n${trust}`],
    [
      "warning followed by dialog with same footer",
      `${warning.trimEnd()}\n  Approve MCP server?\n  ❯ 1. Yes\n  Enter to confirm · Esc to cancel`,
    ],
    ["warning scrolled above a prompt", `${warning.trimEnd()}\n${prompt}`],
    [
      "exit option selected",
      warning
        .replace("❯ 1. I am", "  1. I am")
        .replace("  2. Exit", "❯ 2. Exit"),
    ],
  ])("false: %s", (_n, pane) => expect(isOurWarning(pane)).toBe(false));
});

const T = ["tmux", "-L", "ctg"];
function fake(frames: string[], codes: number[] = []) {
  const calls: string[][] = [];
  let i = 0;
  const run = async (argv: string[]) => {
    calls.push(argv);
    return {
      code: argv.includes("capture-pane") ? (codes[calls.length - 1] ?? 0) : 0,
      stdout: argv.includes("capture-pane")
        ? frames[Math.min(i++, frames.length - 1)]
        : "",
    };
  };
  return { calls, run };
}
const sends = (calls: string[][]) =>
  calls.filter((c) => c.includes("send-keys"));

describe("watch", () => {
  test("confirms once on the 3rd poll, then stops", async () => {
    const f = fake(["", prompt, warning]);
    expect(
      await watch({ tmux: T, target: "s1", intervalMs: 1, run: f.run }),
    ).toBe("confirmed");
    expect(sends(f.calls)).toEqual([[...T, "send-keys", "-t", "s1", "Enter"]]);
    const n = f.calls.length;
    await Bun.sleep(20);
    expect(f.calls.length).toBe(n);
  });

  test("never sends on timeout", async () => {
    for (const frame of ["", prompt]) {
      const f = fake([frame]);
      expect(
        await watch({
          tmux: T,
          target: "s1",
          timeoutMs: 30,
          intervalMs: 5,
          run: f.run,
        }),
      ).toBe("not-found");
      expect(sends(f.calls)).toEqual([]);
    }
  });

  test("non-zero first capture: not-found after 1 call, no send-keys", async () => {
    const f = fake([warning], [1]);
    expect(
      await watch({ tmux: T, target: "%12", intervalMs: 1, run: f.run }),
    ).toBe("not-found");
    expect(f.calls.length).toBe(1);
    expect(sends(f.calls)).toEqual([]);
  });

  test("non-zero later capture stops without send-keys", async () => {
    const f = fake([prompt, warning], [0, 1]);
    expect(
      await watch({ tmux: T, target: "%12", intervalMs: 1, run: f.run }),
    ).toBe("not-found");
    expect(sends(f.calls)).toEqual([]);
  });

  test("trust dialog time is not counted, then confirms", async () => {
    const f = fake([...Array(20).fill(trust), warning]);
    expect(
      await watch({
        tmux: T,
        target: "%1",
        timeoutMs: 30,
        intervalMs: 5,
        run: f.run,
      }),
    ).toBe("confirmed");
  });

  test("trust dialog forever stops at the hard cap", async () => {
    const f = fake([trust]);
    expect(
      await watch({
        tmux: T,
        target: "%1",
        timeoutMs: 10,
        intervalMs: 5,
        hardCapMs: 60,
        run: f.run,
      }),
    ).toBe("not-found");
    expect(sends(f.calls)).toEqual([]);
  });

  test.each(["x; rm -rf", "a b", ""])(
    "invalid target %p never runs",
    async (target) => {
      const f = fake([warning]);
      await expect(watch({ tmux: T, target, run: f.run })).rejects.toThrow();
      expect(f.calls).toEqual([]);
    },
  );
});
