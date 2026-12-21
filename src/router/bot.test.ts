import { expect, spyOn, test } from "bun:test";
import { type Api, GrammyError } from "grammy";
import { createBot, createOutboxApi } from "./bot.ts";

// A fake client records the payload that reaches the wire.
async function call(method: string, payload: Record<string, unknown>) {
  const seen: Record<string, unknown>[] = [];
  const bot = createBot("123:abc", {
    botInfo: {} as never,
    client: {
      fetch: (async (_url: string, init: { body: string }) => {
        seen.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true, result: true }));
      }) as never,
    },
  });
  await (bot.api.raw as never as Record<string, (p: unknown) => unknown>)[
    method
  ]?.(payload);
  return seen[0];
}

const off = { link_preview_options: { is_disabled: true } };

test("link previews are disabled on sendMessage and editMessageText", async () => {
  expect(await call("sendMessage", { chat_id: 1, text: "a" })).toMatchObject(
    off,
  );
  expect(
    await call("editMessageText", { chat_id: 1, message_id: 2, text: "a" }),
  ).toMatchObject(off);
});

test("an explicit link_preview_options wins", async () => {
  const lpo = { is_disabled: false, url: "https://x.y" };
  const p = await call("sendMessage", {
    chat_id: 1,
    text: "a",
    link_preview_options: lpo,
  });
  expect(p?.link_preview_options).toEqual(lpo);
});

test("an explicit undefined link_preview_options gets the default", async () => {
  expect(
    await call("sendMessage", {
      chat_id: 1,
      text: "a",
      link_preview_options: undefined,
    }),
  ).toMatchObject(off);
});

test("other methods are untouched", async () => {
  const p = await call("answerCallbackQuery", { callback_query_id: "x" });
  expect(p).not.toHaveProperty("link_preview_options");
});

test("an apiRoot option sends every call to that root", async () => {
  const urls: string[] = [];
  const bot = createBot("123:abc", {
    botInfo: {} as never,
    client: {
      apiRoot: "http://127.0.0.1:9",
      fetch: (async (url: string) => {
        urls.push(url);
        return new Response(JSON.stringify({ ok: true, result: true }));
      }) as never,
    },
  });
  await bot.api.raw.sendMessage({ chat_id: 1, text: "a" });
  expect(urls).toEqual(["http://127.0.0.1:9/bot123:abc/sendMessage"]);
});

test("a 5xx: bot.api retries it, the outbox Api rethrows it at once", async () => {
  // autoRetry's first 5xx back-off is a 3 s setTimeout: run it at once, keep every other timer real.
  const real = globalThis.setTimeout;
  spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms?: number,
    ...a: unknown[]
  ) => {
    if (ms !== 3000) return real(fn, ms, ...a);
    fn();
    return 0;
  }) as never);
  const make = (build: (fetch: never) => Api) => {
    let n = 0;
    const api = build((async () => {
      n++;
      return new Response(
        JSON.stringify(
          n === 1
            ? { ok: false, error_code: 500, description: "Internal" }
            : { ok: true, result: true },
        ),
      );
    }) as never);
    return { api, calls: () => n };
  };
  const main = make(
    (fetch) =>
      createBot("123:abc", { botInfo: {} as never, client: { fetch } }).api,
  );
  await main.api.raw.sendMessage({ chat_id: 1, text: "a" }); // resolves: the retry succeeded
  expect(main.calls()).toBe(2);
  const out = make((fetch) =>
    createOutboxApi("123:abc", { client: { fetch } }),
  );
  const err = await out.api.raw
    .sendMessage({ chat_id: 1, text: "a" })
    .catch((e) => e);
  expect(err).toBeInstanceOf(GrammyError);
  expect((err as GrammyError).error_code).toBe(500);
  expect(out.calls()).toBe(1);
});

test("the outbox Api keeps the link-preview default and the apiRoot", async () => {
  const seen: [string, Record<string, unknown>][] = [];
  const api = createOutboxApi("123:abc", {
    client: {
      apiRoot: "http://127.0.0.1:9",
      fetch: (async (url: string, init: { body: string }) => {
        seen.push([url, JSON.parse(init.body)]);
        return new Response(JSON.stringify({ ok: true, result: true }));
      }) as never,
    },
  });
  await api.raw.sendMessage({ chat_id: 1, text: "a" });
  expect(seen[0]?.[0]).toBe("http://127.0.0.1:9/bot123:abc/sendMessage");
  expect(seen[0]?.[1]).toMatchObject(off);
});
