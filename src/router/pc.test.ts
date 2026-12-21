import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import { errorsLast24h, log, resetErrors } from "./log.ts";
import {
  createPc,
  orderFromVitals,
  pcKeyboard,
  refreshCallbackData,
} from "./pc.ts";
import { defaultDisk, defaultNvidia, defaultVitals } from "./pc-collect.ts";

const put = (root: string, rel: string, body: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
};

// Two /proc/stat samples: the second one is 80% busy.
function fixture(opts: { laptop: boolean }) {
  const proc = tmpDir("pc-p-");
  const sys = tmpDir("pc-s-");
  put(proc, "stat", "cpu  100 0 100 800 0 0 0 0 0 0\n");
  put(proc, "loadavg", "0.50 1.25 2.00 1/100 5\n");
  put(proc, "uptime", "93784.12 1.0\n");
  put(
    proc,
    "meminfo",
    "MemTotal: 16000000 kB\nMemAvailable: 4000000 kB\nSwapTotal: 2000000 kB\nSwapFree: 1000000 kB\n",
  );
  put(sys, "class/hwmon/hwmon0/temp1_input", "40000\n");
  put(sys, "class/hwmon/hwmon1/temp1_input", "60000\n");
  put(sys, "class/power_supply/AC/type", "Mains\n");
  put(sys, "class/power_supply/AC/online", "0\n");
  if (opts.laptop) {
    put(sys, "class/drm/card0/device/gpu_busy_percent", "37\n");
    put(sys, "class/power_supply/BAT0/type", "Battery\n");
    put(sys, "class/power_supply/BAT0/capacity", "55\n");
    put(sys, "class/power_supply/BAT0/status", "Discharging\n");
  }
  let n = 0; // each sleep adds 500 ticks, 80% busy
  const sleep = async () => {
    n++;
    put(
      proc,
      "stat",
      `cpu  ${100 + 300 * n} 0 ${100 + 100 * n} ${800 + 100 * n} 0 0 0 0 0 0\n`,
    );
  };
  return { proc, sys, sleep };
}

const GB = 1e9;
const base = (f: ReturnType<typeof fixture>) => ({
  procRoot: f.proc,
  sysRoot: f.sys,
  sleep: f.sleep,
  home: "/home/u",
  which: () => null,
  vitals: async () => [] as string[],
  errors24h: () => 3,
  version: "1.2.3",
  disk: async (p: string) => ({
    free: 50 * GB,
    total: 200 * GB,
    dev: p === "/" ? 1 : 1,
  }),
});

describe("pc readers", () => {
  test("laptop with AMD GPU: all lines in the fixed order", async () => {
    const pc = createPc(base(fixture({ laptop: true })));
    const s = await pc.read();
    expect(s).toMatchObject({
      cpuPct: 80,
      load: [0.5, 1.25, 2],
      gpuPct: 37,
      tempC: 50,
      uptimeS: 93784,
      battery: { pct: 55, charging: false, onAc: false },
      ram: { usedPct: 75, availKb: 4000000 },
      swap: { totalKb: 2000000, usedKb: 1000000 },
    });
    expect(s.disks).toHaveLength(1);
    const { html } = await pc.render();
    const lines = html.split("\n").filter((l) => l.startsWith("▸"));
    expect(lines.map((l) => l.split(" ")[1])).toEqual([
      "CPU",
      "RAM",
      "GPU",
      "Temperatura",
      "/",
      "Batteria",
      "Acceso",
      "Router",
    ]);
    expect(html).toStartWith("🖥 <b>PC</b>\n\n▌ <b>Carico</b>\n▸ CPU");
    expect(html).toContain("▌ <b>Stato</b>");
    expect(html).toContain("▌ <b>Sistema</b>");
    expect(html).toContain("Batteria 55% · a batteria");
    expect(html).toContain("Router 1.2.3 · errori 24h: 3");
  });

  test("desktop without battery or GPU: lines omitted, no throw", async () => {
    const pc = createPc(base(fixture({ laptop: false })));
    const s = await pc.read();
    expect(s.battery).toBeUndefined();
    expect(s.gpuPct).toBeUndefined();
    const { html } = await pc.render();
    expect(html).not.toContain("Batteria");
    expect(html).not.toContain("GPU");
  });

  test("empty roots: only the router line", async () => {
    const pc = createPc({
      procRoot: "/nonexistent",
      sysRoot: "/nonexistent",
      sleep: async () => {},
      which: () => null,
      disk: async () => null,
      vitals: async () => [],
      errors24h: () => 0,
      version: "x",
    });
    expect((await pc.render()).html).toBe(
      "🖥 <b>PC</b>\n\n▌ <b>Sistema</b>\n▸ Router x · errori 24h: 0",
    );
  });

  test("home shown only on another device; nvidia-smi only when on PATH", async () => {
    const f = fixture({ laptop: false });
    const split = createPc({
      ...base(f),
      which: () => "/usr/bin/nvidia-smi",
      nvidia: async () => "81\n",
      disk: async (p) => ({
        free: 10 * GB,
        total: 100 * GB,
        dev: p === "/" ? 1 : 2,
      }),
    });
    const s = await split.read();
    expect(s.disks.map((d) => d.path)).toEqual(["/", "~"]);
    expect(s.gpuPct).toBe(81);
  });

  test("Vitals order first, loaded at start", async () => {
    const f = fixture({ laptop: true });
    const pc = createPc({
      ...base(f),
      vitals: async () => [
        "_memory_usage_",
        "_gpu#1_usage_",
        "__temperature_avg__",
        "_storage_free_",
        "_processor_usage_",
      ],
    });
    await pc.start();
    pc.stop();
    const first = (await pc.render()).html
      .split("\n")
      .filter((l) => l.startsWith("▸"))
      .slice(0, 5)
      .map((l) => l.split(" ")[1]);
    expect(first).toEqual(["RAM", "GPU", "CPU", "Temperatura", "/"]); // the Vitals order holds inside each group
    expect(orderFromVitals(["nope"])[0]).toBe("cpu");
  });

  test("error counter and keyboard", () => {
    resetErrors();
    log("x_error");
    log("fine");
    expect(errorsLast24h()).toBe(1);
    expect(errorsLast24h(Date.now() + 86_400_001)).toBe(0);
    resetErrors();
    expect(pcKeyboard((rows) => rows)).toEqual([
      [["🔄 aggiorna", refreshCallbackData]],
    ]);
    expect(refreshCallbackData).toBe("pc:r");
  });
});

describe("pc alerts (R-74)", () => {
  function alerts() {
    const f = fixture({ laptop: true });
    let t = 0;
    let free = 50 * GB;
    const sent: string[] = [];
    const pc = createPc({
      ...base(f),
      disk: async () => ({ free, total: 200 * GB, dev: 1 }),
      notify: async (h) => void sent.push(h),
      now: () => t,
    });
    const setMem = (avail: number) =>
      put(
        f.proc,
        "meminfo",
        `MemTotal: 16000000 kB\nMemAvailable: ${avail} kB\n`,
      );
    return {
      pc,
      sent,
      f,
      setMem,
      setFree: (n: number) => (free = n),
      adv: (ms: number) => (t += ms),
      bat: (cap: number, status: string, ac: string) => {
        put(f.sys, "class/power_supply/BAT0/capacity", `${cap}\n`);
        put(f.sys, "class/power_supply/BAT0/status", `${status}\n`);
        put(f.sys, "class/power_supply/AC/online", `${ac}\n`);
      },
      temp: (c: number) =>
        put(f.sys, "class/hwmon/hwmon1/temp1_input", `${c * 1000}\n`),
    };
  }

  test("battery: one alert per episode, re-armed by charging", async () => {
    const a = alerts();
    a.bat(10, "Discharging", "0");
    await a.pc.checkAlerts();
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(1);
    a.bat(12, "Charging", "1");
    await a.pc.checkAlerts();
    a.bat(10, "Discharging", "0");
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(2);
  });

  test("disk: below 10 GB alerts once; re-arms only above 12 GB", async () => {
    const a = alerts();
    a.setFree(9 * GB);
    await a.pc.checkAlerts();
    a.setFree(11 * GB);
    await a.pc.checkAlerts();
    a.setFree(9 * GB);
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(1);
    a.setFree(13 * GB);
    await a.pc.checkAlerts();
    a.setFree(9 * GB);
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(2);
  });

  test("RAM and temperature need 2 minutes above; a dip resets the clock; re-arm below", async () => {
    const a = alerts();
    a.setMem(1000000); // 94 %
    a.temp(95); // average of 40 and 95 stays under 90: push both
    put(a.f.sys, "class/hwmon/hwmon0/temp1_input", "95000\n");
    await a.pc.checkAlerts();
    a.adv(119_000);
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(0);
    a.adv(1000);
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(2);
    a.adv(600_000);
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(2);
    a.setMem(8000000); // recovered
    await a.pc.checkAlerts();
    a.adv(1000);
    a.setMem(1000000);
    await a.pc.checkAlerts();
    a.adv(120_000);
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(3);
  });

  test("a failed notify is retried; the loop starts only with notify; sleep line in /pc", async () => {
    const f = fixture({ laptop: true });
    put(f.sys, "class/power_supply/BAT0/capacity", "5\n");
    let fail = true;
    const sent: string[] = [];
    const pc = createPc({
      ...base(f),
      notify: async (h) => {
        if (fail) throw new Error("x");
        sent.push(h);
      },
      sleepActive: () => false,
    });
    await pc.checkAlerts();
    fail = false;
    await pc.checkAlerts();
    expect(sent).toHaveLength(1);
    expect((await pc.render()).html).toContain(
      "avviso sospensione: non attivo",
    );
    const quiet = createPc({ ...base(f), sleepActive: () => true });
    expect((await quiet.render()).html).not.toContain("avviso sospensione");
  });

  test("peripheral batteries (scope Device) are ignored; USB-C or Full counts as AC", async () => {
    const a = alerts();
    put(a.f.sys, "class/power_supply/hidpp_battery_0/type", "Battery\n");
    put(a.f.sys, "class/power_supply/hidpp_battery_0/scope", "Device\n");
    put(a.f.sys, "class/power_supply/hidpp_battery_0/capacity", "10\n");
    put(a.f.sys, "class/power_supply/BAT0/scope", "System\n");
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(0);
    expect((await a.pc.read()).battery?.pct).toBe(55);
    a.bat(10, "Not charging", "0");
    put(a.f.sys, "class/power_supply/ucsi/type", "USB\n");
    put(a.f.sys, "class/power_supply/ucsi/online", "1\n");
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(0);
    put(a.f.sys, "class/power_supply/ucsi/online", "0\n");
    a.bat(10, "Full", "0");
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(0);
    a.bat(10, "Charging", "0");
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(0);
  });

  test("thresholds are strict: 15 %, 10 GB, 90 % and 90 °C do not alert", async () => {
    const a = alerts();
    a.bat(15, "Discharging", "0");
    a.setFree(10 * GB);
    a.setMem(1600000); // exactly 90 %
    put(a.f.sys, "class/hwmon/hwmon0/temp1_input", "140000\n"); // average 100 -> use two sensors at 90
    put(a.f.sys, "class/hwmon/hwmon0/temp1_input", "90000\n");
    a.temp(90);
    await a.pc.checkAlerts();
    a.adv(200_000);
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(0);
  });

  test("a spike that dips below does not count as sustained", async () => {
    const a = alerts();
    a.setMem(1000000);
    await a.pc.checkAlerts();
    a.adv(100_000);
    a.setMem(8000000);
    await a.pc.checkAlerts();
    a.adv(1000);
    a.setMem(1000000);
    await a.pc.checkAlerts();
    a.adv(100_000);
    await a.pc.checkAlerts();
    expect(a.sent).toHaveLength(0);
  });

  test("a long gap between passes (suspend) restarts the clocks; the pass skips the CPU sample", async () => {
    const f = fixture({ laptop: true });
    let t = 0;
    let samples = 0;
    const sent: string[] = [];
    const pc = createPc({
      ...base(f),
      sleep: async () => void samples++,
      notify: async (h) => void sent.push(h),
      now: () => t,
    });
    put(f.proc, "meminfo", "MemTotal: 16000000 kB\nMemAvailable: 1000000 kB\n");
    await pc.checkAlerts();
    t += 3 * 3600_000; // slept
    await pc.checkAlerts();
    expect(sent).toHaveLength(0);
    t += 120_000;
    await pc.checkAlerts();
    expect(sent).toHaveLength(1);
    expect(samples).toBe(0);
  });

  test("stop() during start()'s Vitals read leaves no timer", async () => {
    const f = fixture({ laptop: true });
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let ticks = 0;
    const pc = createPc({
      ...base(f),
      vitals: async () => {
        await gate;
        return [];
      },
      notify: async () => void ticks++,
      alertMs: 5,
    });
    const started = pc.start();
    pc.stop();
    release();
    await started;
    put(f.sys, "class/power_supply/BAT0/capacity", "5\n");
    await Bun.sleep(30);
    expect(ticks).toBe(0);
  });
});

describe("pc deadlines", () => {
  const script = (body: string) => {
    const f = join(tmpDir("pc-bin-"), "x");
    writeFileSync(f, body, { mode: 0o755 });
    return f;
  };

  test("a hung nvidia-smi (grandchild holds stdout) rejects at the deadline", async () => {
    const t0 = Date.now();
    await expect(
      defaultNvidia(300, script("#!/bin/sh\nsleep 30 &\nwait\n")),
    ).rejects.toThrow("timeout");
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  test("failing gsettings gives no Vitals order", async () => {
    const h = tmpDir("pc-h-");
    const dir = join(
      h,
      ".local/share/gnome-shell/extensions/Vitals@CoreCoding.com/schemas",
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "f"), "");
    const bad = script("#!/bin/sh\necho \"'x'\"\nexit 1\n");
    expect(await defaultVitals(h, 300, bad)).toEqual([]);
  });

  test("a statfs that never returns gives null, and is started once per path", async () => {
    let calls = 0;
    const never = (() => {
      calls++;
      return new Promise(() => {});
    }) as never;
    const p = tmpDir("pc-never-"); // unique key: the hung call stays in the inflight map
    expect(await defaultDisk(p, 50, never)).toBeNull();
    expect(await defaultDisk(p, 50, never)).toBeNull();
    expect(calls).toBe(1);
  });

  test("a rejecting statfs gives null", async () => {
    const bad = (() => Promise.reject(new Error("x"))) as never;
    expect(await defaultDisk("/usr", 1000, bad)).toBeNull();
  });

  test("free = bavail*bsize, total = blocks*bsize", async () => {
    const ok = (async () => ({
      bavail: 2,
      bfree: 5,
      blocks: 10,
      bsize: 4,
    })) as never;
    expect(await defaultDisk("/tmp", 1000, ok)).toMatchObject({
      free: 8,
      total: 40,
    });
  });
});
