// `/pc` (R-73): readers over injectable /proc and /sys roots. Missing sources are omitted, never an error.
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { home as homeDir } from "../shared/paths.ts";
import { escapeHtml } from "../shared/text.ts";
import { codeFields, errorsLast24h, log } from "./log.ts";
import { head, ICON } from "./look.ts";
import {
  cpuTimes,
  defaultDisk,
  defaultNvidia,
  defaultVitals,
  ls,
  text,
} from "./pc-collect.ts";

export const refreshCallbackData = "pc:r";
/** `keyboard` is the one from `buttonKit(ctx)`. */
export const pcKeyboard = <K>(keyboard: (rows: [string, string][][]) => K): K =>
  keyboard([[["🔄 aggiorna", refreshCallbackData]]]);

type Disk = { path: string; freeBytes: number; totalBytes: number };
type PcSnapshot = {
  cpuPct?: number;
  load?: [number, number, number];
  ram?: { totalKb: number; availKb: number; usedPct: number };
  swap?: { totalKb: number; usedKb: number };
  gpuPct?: number;
  tempC?: number;
  disks: Disk[];
  battery?: { pct: number; charging: boolean; onAc: boolean };
  uptimeS?: number;
};

export type PcDeps = {
  procRoot?: string;
  sysRoot?: string;
  sleep?: (ms: number) => Promise<void>;
  sampleMs?: number;
  home?: string;
  /** Free/total bytes and device id of a path; null when unreadable. */
  disk?: (
    path: string,
  ) => Promise<{ free: number; total: number; dev: number } | null>;
  /** Full path of `nvidia-smi` or null. */
  which?: (cmd: string) => string | null;
  /** Output of `nvidia-smi` utilization query. */
  nvidia?: () => Promise<string>;
  /** Vitals `hot-sensors` order (raw sensor ids); [] when Vitals is absent. */
  vitals?: () => Promise<string[]>;
  errors24h?: () => number;
  version?: string;
  /** Posts one ringing message in General (R-74); the alert loop runs only when given. */
  notify?: (html: string) => Promise<void>;
  now?: () => number;
  /** Alert check period (default 60 s). */
  alertMs?: number;
  /** false = the pre-suspend watcher is not running: `/pc` says so (R-75). */
  sleepActive?: () => boolean;
};

type AlertKey = "battery" | "disk" | "ram" | "temp";
// R-74: once per episode; `fired` re-arms on recovery (hysteresis for the disk), `since` = above-threshold start.
type AlertState = { fired: boolean; since?: number };
const SUSTAIN_MS = 120_000;

const num = (s: string | undefined) => {
  const n = Number(s?.trim());
  return s?.trim() && Number.isFinite(n) ? n : undefined;
};
type Key = "cpu" | "ram" | "gpu" | "temp" | "disk" | "battery" | "uptime";
const FIXED: Key[] = ["cpu", "ram", "gpu", "temp", "disk", "battery", "uptime"];
// Vitals sensor id -> line; first match wins, unknown ids are ignored.
const VITALS: [RegExp, Key][] = [
  [/processor|load/, "cpu"],
  [/memory|swap/, "ram"],
  [/gpu/, "gpu"],
  [/temperature/, "temp"],
  [/storage/, "disk"],
  [/battery/, "battery"],
  [/uptime/, "uptime"],
];

export const orderFromVitals = (ids: string[]): Key[] => {
  const out: Key[] = [];
  for (const id of ids) {
    const k = VITALS.find(([re]) => re.test(id))?.[1];
    if (k && !out.includes(k)) out.push(k);
  }
  return [...out, ...FIXED.filter((k) => !out.includes(k))];
};

const gb = (b: number) => `${(b / 1e9).toFixed(b < 1e10 ? 1 : 0)} GB`;
const gib = (kb: number) => `${(kb / 1048576).toFixed(1)} GB`;
const dur = (s: number) => {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}g ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};

export function createPc(deps: PcDeps = {}) {
  const proc = deps.procRoot ?? "/proc";
  const sys = deps.sysRoot ?? "/sys";
  const home = deps.home ?? homeDir();
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const disk = deps.disk ?? defaultDisk;
  const which = deps.which ?? ((c: string) => Bun.which(c));
  const nvidia = deps.nvidia ?? defaultNvidia;
  const vitalsRead = deps.vitals ?? (() => defaultVitals(home));
  let order: Key[] = FIXED;
  let timer: ReturnType<typeof setInterval> | undefined;
  let alertTimer: ReturnType<typeof setInterval> | undefined;
  const now = deps.now ?? Date.now;
  const states: Record<AlertKey, AlertState> = {
    battery: { fired: false },
    disk: { fired: false },
    ram: { fired: false },
    temp: { fired: false },
  };
  let checking = false;
  let stopped = true;
  let lastCheck: number | undefined;

  const loadOrder = async () => {
    try {
      order = orderFromVitals(await vitalsRead());
    } catch {
      log("pc_vitals_failed");
    }
  };

  async function readCpu(): Promise<number | undefined> {
    const a = await cpuTimes(proc);
    if (!a) return undefined;
    await sleep(deps.sampleMs ?? 250);
    const b = await cpuTimes(proc);
    if (!b || b.total <= a.total) return undefined;
    return Math.round((1 - (b.idle - a.idle) / (b.total - a.total)) * 100);
  }

  async function readMem(): Promise<Pick<PcSnapshot, "ram" | "swap">> {
    const m: Record<string, number> = {};
    for (const l of ((await text(join(proc, "meminfo"))) ?? "").split("\n")) {
      const [k, v] = l.split(":");
      const n = num(v?.replace("kB", ""));
      if (k && n !== undefined) m[k] = n;
    }
    const out: Pick<PcSnapshot, "ram" | "swap"> = {};
    if (m.MemTotal && m.MemAvailable !== undefined)
      out.ram = {
        totalKb: m.MemTotal,
        availKb: m.MemAvailable,
        usedPct: Math.round((1 - m.MemAvailable / m.MemTotal) * 100),
      };
    if (m.SwapTotal && m.SwapFree !== undefined)
      out.swap = { totalKb: m.SwapTotal, usedKb: m.SwapTotal - m.SwapFree };
    return out;
  }

  async function readBattery(): Promise<PcSnapshot["battery"]> {
    const base = join(sys, "class/power_supply");
    let bat: PcSnapshot["battery"];
    let onAc = false;
    for (const d of (await ls(base)).sort()) {
      const type = (await text(join(base, d, "type")))?.trim();
      // a charger: Mains, or USB-C / PD supplies
      if (
        /^(Mains|USB.*)$/.test(type ?? "") &&
        (await text(join(base, d, "online")))?.trim() === "1"
      )
        onAc = true;
      if (type !== "Battery" || bat) continue;
      // wireless mouse, headset: `scope` is Device, not the PC
      if ((await text(join(base, d, "scope")))?.trim() === "Device") continue;
      const pct = num(await text(join(base, d, "capacity")));
      const status = (await text(join(base, d, "status")))?.trim();
      if (pct !== undefined) {
        bat = { pct, charging: status === "Charging", onAc: false };
        if (status === "Full") onAc = true;
      }
    }
    return bat && { ...bat, onAc: onAc || bat.charging };
  }

  async function readTemp(): Promise<number | undefined> {
    const base = join(sys, "class/hwmon");
    const v: number[] = [];
    for (const h of await ls(base))
      for (const f of await ls(join(base, h)))
        if (/^temp\d+_input$/.test(f)) {
          const n = num(await text(join(base, h, f)));
          if (n !== undefined && n > 0) v.push(n / 1000);
        }
    return v.length
      ? Math.round(v.reduce((a, b) => a + b, 0) / v.length)
      : undefined;
  }

  async function readGpu(): Promise<number | undefined> {
    const base = join(sys, "class/drm");
    for (const c of (await ls(base)).sort()) {
      if (!/^card\d+$/.test(c)) continue;
      const n = num(await text(join(base, c, "device/gpu_busy_percent")));
      if (n !== undefined) return n;
    }
    if (!which("nvidia-smi")) return undefined;
    return num((await nvidia().catch(() => "")).split("\n")[0]);
  }

  async function readDisks(): Promise<Disk[]> {
    const [root, h] = await Promise.all([disk("/"), disk(home)]);
    const out: Disk[] = [];
    if (root)
      out.push({ path: "/", freeBytes: root.free, totalBytes: root.total });
    if (h && (!root || h.dev !== root.dev))
      out.push({ path: "~", freeBytes: h.free, totalBytes: h.total });
    return out;
  }

  /** `lean` (alert pass): only RAM, temperature, disks and battery; no CPU sample, GPU, load or uptime. */
  async function read(lean = false): Promise<PcSnapshot> {
    const none = Promise.resolve(undefined);
    const [cpuPct, mem, gpuPct, tempC, disks, battery, loadT, upT] =
      await Promise.all([
        lean ? none : readCpu(),
        readMem(),
        lean ? none : readGpu(),
        readTemp(),
        readDisks(),
        readBattery(),
        lean ? none : text(join(proc, "loadavg")),
        lean ? none : text(join(proc, "uptime")),
      ]);
    const l = loadT?.split(/\s+/).slice(0, 3).map(Number);
    const snap: PcSnapshot = { disks, ...mem };
    if (cpuPct !== undefined) snap.cpuPct = cpuPct;
    if (l?.length === 3 && !l.some(Number.isNaN))
      snap.load = l as [number, number, number];
    if (gpuPct !== undefined) snap.gpuPct = gpuPct;
    if (tempC !== undefined) snap.tempC = tempC;
    if (battery) snap.battery = battery;
    const up = num(upT?.split(" ")[0]);
    if (up !== undefined) snap.uptimeS = Math.floor(up);
    return snap;
  }

  /** Updates one alert; returns true when it must fire now. `bad` = over threshold, `clear` = recovered. */
  const step = (k: AlertKey, bad: boolean, clear: boolean, sustainMs = 0) => {
    const st = states[k];
    if (clear) {
      st.fired = false;
      st.since = undefined;
    }
    if (!bad) {
      st.since = undefined;
      return false;
    }
    st.since ??= now();
    return !st.fired && now() - st.since >= sustainMs;
  };

  /** One pass over the readings (R-74); values are in the messages only, never in logs. */
  async function checkAlerts(): Promise<void> {
    const notify = deps.notify;
    if (checking || !notify) return;
    checking = true;
    try {
      // a long gap between passes (suspend): the «2 minutes» clocks start over instead of firing at once
      const t0 = now();
      if (
        lastCheck !== undefined &&
        t0 - lastCheck > 2 * (deps.alertMs ?? 60_000)
      )
        for (const k of Object.keys(states) as AlertKey[])
          states[k].since = undefined;
      lastCheck = t0;
      const s = await read(true);
      const root = s.disks.find((d) => d.path === "/");
      const due: [AlertKey, string][] = [];
      const b = s.battery;
      if (b && step("battery", b.pct < 15 && !b.onAc, b.onAc))
        due.push([
          "battery",
          head("🔋", "Batteria scarica", `${b.pct}%, non in carica`),
        ]);
      if (root) {
        const free = root.freeBytes;
        if (step("disk", free < 10e9, free > 12e9))
          due.push([
            "disk",
            head("💽", "Disco quasi pieno", `/ libero ${gb(free)}`),
          ]);
      }
      if (s.ram) {
        const u = s.ram.usedPct;
        if (step("ram", u > 90, u <= 90, SUSTAIN_MS))
          due.push(["ram", head("💾", "RAM alta", `${u}% da 2 minuti`)]);
      }
      if (s.tempC !== undefined) {
        const t = s.tempC;
        if (step("temp", t > 90, t <= 90, SUSTAIN_MS))
          due.push([
            "temp",
            head("🌡", "Temperatura alta", `${t} °C da 2 minuti`),
          ]);
      }
      for (const [k, html] of due) {
        states[k].fired = true;
        // a failed send is retried at the next check
        await notify(html).catch((e) => {
          states[k].fired = false;
          log("pc_error", codeFields(e));
        });
      }
    } catch (e) {
      log("pc_error", codeFields(e));
    } finally {
      checking = false;
    }
  }

  const lines = (s: PcSnapshot): Record<Key, string | undefined> => ({
    cpu:
      s.cpuPct === undefined
        ? undefined
        : `CPU ${s.cpuPct}%${s.load ? ` · carico ${s.load.map((x) => x.toFixed(2)).join(" ")}` : ""}`,
    ram:
      s.ram &&
      `RAM ${gib(s.ram.totalKb - s.ram.availKb)} / ${gib(s.ram.totalKb)} (${s.ram.usedPct}%)${
        s.swap ? ` · swap ${gib(s.swap.usedKb)} / ${gib(s.swap.totalKb)}` : ""
      }`,
    gpu: s.gpuPct === undefined ? undefined : `GPU ${s.gpuPct}%`,
    temp: s.tempC === undefined ? undefined : `Temperatura media ${s.tempC} °C`,
    disk: s.disks.length
      ? s.disks
          .map(
            (d) => `${d.path} libero ${gb(d.freeBytes)} di ${gb(d.totalBytes)}`,
          )
          .join("\n")
      : undefined,
    battery:
      s.battery &&
      `Batteria ${s.battery.pct}% · ${s.battery.onAc ? (s.battery.charging ? "in carica" : "rete") : "a batteria"}`,
    uptime: s.uptimeS === undefined ? undefined : `Acceso da ${dur(s.uptimeS)}`,
  });

  // F-33: bold title, then three groups (carico, stato, sistema); inside a group the Vitals order holds
  const GROUPS: [string, Key[]][] = [
    ["Carico", ["cpu", "ram", "gpu"]],
    ["Stato", ["temp", "disk", "battery"]],
  ];
  async function render(): Promise<{ html: string }> {
    const l = lines(await read());
    const rows = (keys: Key[]) =>
      order
        .filter((k) => keys.includes(k))
        .flatMap((k) => (l[k] ?? "").split("\n"))
        .filter(Boolean);
    const system = rows(["uptime"]);
    if (deps.sleepActive?.() === false)
      system.push("avviso sospensione: non attivo");
    system.push(
      `Router ${deps.version ?? pkg.version} · errori 24h: ${(deps.errors24h ?? errorsLast24h)()}`,
    );
    const out = [head(ICON.pc, "PC")];
    for (const [title, body] of [
      ...GROUPS.map(([t, k]) => [t, rows(k)] as const),
      ["Sistema", system] as const,
    ])
      if (body.length)
        out.push(
          "",
          `▌ <b>${title}</b>`,
          ...body.map((r) => `▸ ${escapeHtml(r)}`),
        );
    return { html: out.join("\n") };
  }

  return {
    read,
    render,
    /** Reads the Vitals order now and then hourly; safe to call once at router start. */
    async start(): Promise<void> {
      stopped = false;
      await loadOrder();
      if (stopped) return;
      timer = setInterval(() => void loadOrder(), 3_600_000);
      timer.unref?.();
      if (deps.notify) {
        alertTimer = setInterval(
          () => void checkAlerts(),
          deps.alertMs ?? 60_000,
        );
        alertTimer.unref?.();
      }
    },
    /** One alert pass (the loop calls it every `alertMs`). */
    checkAlerts,
    stop(): void {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (alertTimer) clearInterval(alertTimer);
      alertTimer = undefined;
    },
  };
}
