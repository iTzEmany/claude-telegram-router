import { afterEach, expect, spyOn, test } from "bun:test";
import { openQuestion } from "../test/native-ask.ts";
import {
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";
import * as quietMod from "./quiet.ts";

// The ring rule wired through the real router (R-91, R-92, R-97, R-100).
let h: Harness;
afterEach(() => h.stop());

const mirror = (pid: number, kind: string, text: string, extra = {}) =>
  ({
    type: "mirror",
    v: 1,
    claudePid: pid,
    kind,
    text,
    parts: kind === "prompt" ? [] : [{ html: text, plain: text }],
    ...extra,
  }) as never;
const hook = async (pid: number, msgs: unknown[]) => {
  const c = await h.connect(pid, "/x", false);
  for (const m of msgs) c.send(m as never);
  return c;
};
const sent = () => h.tg.callsOf("sendMessage");
const flagOf = (text: string) =>
  sent().find((m) => String(m.text).includes(text))?.disable_notification;
const owner = (text: string, threadId?: number) =>
  h.tg.message({ chatId: GROUP, fromId: USER, threadId, text });
const cfg = (presenceMinutes?: number) => ({
  config: {
    groupChatId: GROUP,
    allowRawInput: true,
    ...(presenceMinutes === undefined ? {} : { presenceMinutes }),
  },
});

test("under /silenzio a final and a form are silent, a permission request rings, after off a final rings (R-97)", async () => {
  h = await startHarness({ router: { formBumpMs: 20 } });
  const { c } = await h.join(1, h.project("a"));
  owner("/silenzio 30m");
  await waitFor(() => flagOf("fino alle") !== undefined);
  await hook(1, [mirror(1, "final", "risposta uno")]);
  openQuestion(c, [
    { question: "Domanda Q", header: "H", options: ["a", "b"] },
  ]);
  c.send({
    type: "permission_request",
    request_id: "r1",
    tool_name: "Bash",
    description: "perm",
    input_preview: "",
  } as never);
  await waitFor(() => flagOf("Permesso") !== undefined);
  await waitFor(() => flagOf("Domanda Q") !== undefined);
  expect(flagOf("risposta uno")).toBe(true);
  expect(flagOf("Domanda Q")).toBe(true);
  expect(flagOf("Permesso")).toBe(false);
  owner("/silenzio off");
  await waitFor(() => flagOf("1 risposta") !== undefined); // the end digest, ringing: something happened
  expect(flagOf("1 risposta")).toBe(false);
  await hook(1, [mirror(1, "final", "risposta due")]);
  await waitFor(() => flagOf("risposta due") !== undefined);
  expect(flagOf("risposta due")).toBe(false);
});

test("a form rings under /mute and in the presence window", async () => {
  h = await startHarness({ router: { formBumpMs: 20 } });
  const { c, threadId } = await h.join(1, h.project("a"));
  owner("/mute", threadId);
  await hook(1, [mirror(1, "prompt", "p")]);
  openQuestion(c, [
    { question: "Domanda F", header: "H", options: ["a", "b"] },
  ]);
  await waitFor(() => flagOf("Domanda F") !== undefined);
  expect(flagOf("Domanda F")).toBe(false);
});

test("presence: prompt silences the final and the long-final document; a phone message ends it; presenceMinutes 0 turns it off", async () => {
  h = await startHarness({ router: {} });
  const { threadId } = await h.join(1, h.project("a"));
  await hook(1, [
    mirror(1, "prompt", "p"),
    mirror(1, "final", "x".repeat(9000), { parts: [] }),
    mirror(1, "final", "corta"),
  ]);
  await waitFor(() => h.tg.callsOf("sendDocument").length === 1);
  await waitFor(() => flagOf("corta") !== undefined);
  expect(String(h.tg.callsOf("sendDocument")[0]?.disable_notification)).toBe(
    "true",
  );
  expect(flagOf("corta")).toBe(true);
  owner("dal telefono", threadId); // R-92
  await Bun.sleep(100);
  await hook(1, [mirror(1, "final", "dopo il telefono")]);
  await waitFor(() => flagOf("dopo il telefono") !== undefined);
  expect(flagOf("dopo il telefono")).toBe(false);
});

test("presenceMinutes 0 from router.json: a terminal prompt silences nothing", async () => {
  h = await startHarness({ router: { ...cfg(0) } });
  await h.join(1, h.project("a"));
  await hook(1, [mirror(1, "prompt", "p"), mirror(1, "final", "risposta")]);
  await waitFor(() => flagOf("risposta") !== undefined);
  expect(flagOf("risposta")).toBe(false);
});

test("the presence window dies with the session: a rejoined pid rings", async () => {
  h = await startHarness({ router: { graceMs: 20 } });
  const { c } = await h.join(1, h.project("a"));
  await hook(1, [mirror(1, "prompt", "p")]);
  await Bun.sleep(50);
  c.close();
  await waitFor(() => c.closed);
  await Bun.sleep(150);
  await h.join(1, h.project("a"));
  await hook(1, [mirror(1, "final", "nuova")]);
  await waitFor(() => flagOf("nuova") !== undefined);
  expect(flagOf("nuova")).toBe(false);
});

test("a PC alert goes through quiet.note() (F-09) and rings", async () => {
  let notes = 0;
  const orig = quietMod.createQuiet;
  const spy = spyOn(quietMod, "createQuiet").mockImplementation((o) => {
    const q = orig(o);
    const note = q.note;
    q.note = () => {
      notes++;
      note();
    };
    return q;
  });
  try {
    h = await startHarness({
      router: {
        pc: {
          vitals: async () => [],
          alertMs: 10,
          disk: async () => ({ free: 1e9, total: 200e9, dev: 1 }),
        },
      },
    });
    await waitFor(() => flagOf("Disco quasi pieno") !== undefined);
    expect(notes).toBe(1);
    expect(flagOf("Disco quasi pieno")).toBe(false);
  } finally {
    spy.mockRestore();
  }
});
