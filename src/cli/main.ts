export {}; // make this a module (top-level await)

const USAGE = `Usage: telegram-router <command>

Commands:
  setup  Guided setup: check token, group and permissions, write the config
  run    Start the router service (foreground)
  status  Router state: chats, last errors (add --line for the one-line form)
  restart  Restart the router service, then print the status line
  logs [-n N]  How to read the last N (default 50) router log lines
  status --line  One-line connection status of this chat (exit 1 if not a tgrouter chat)
  help   Show this help
`;

const cmd = process.argv[2];
if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
  process.stdout.write(USAGE);
} else if (cmd === "run") {
  // src/router/main.ts has no exported entry: importing it starts the router.
  await import("../router/main.ts");
} else if (cmd === "status") {
  const arg = process.argv[3];
  if (process.argv.length > 4 || (arg !== undefined && arg !== "--line")) {
    process.stderr.write(`Usage: telegram-router status [--line]\n`);
    process.exit(2);
  }
  const { runStatus } = await import("./status.ts");
  const { socketPath } = await import("../shared/paths.ts");
  process.exit(
    process.argv[3] === "--line"
      ? await runStatus({
          socket: socketPath(process.env),
          out: console.log,
        })
      : await (await import("./admin.ts")).runAdminStatus({
          socket: socketPath(process.env),
          out: console.log,
        }),
  );
} else if (cmd === "restart") {
  if (process.argv.length > 3) {
    process.stderr.write("Usage: telegram-router restart\n");
    process.exit(2);
  }
  const { runRestart } = await import("./admin.ts");
  const { runStatus } = await import("./status.ts");
  const { socketPath } = await import("../shared/paths.ts");
  process.exit(
    await runRestart({
      out: console.log,
      err: (l) => process.stderr.write(`${l}\n`),
      status: (out) => runStatus({ socket: socketPath(process.env), out }),
    }),
  );
} else if (cmd === "logs") {
  const { runLogs } = await import("./admin.ts");
  const a = process.argv.slice(3);
  if (a.length > 0 && !(a.length === 2 && a[0] === "-n")) {
    process.stderr.write("Usage: telegram-router logs [-n N]\n");
    process.exit(2);
  }
  process.exit(
    runLogs({
      n: a.length ? Number(a[1]) : undefined,
      out: console.log,
      err: (l) => process.stderr.write(`${l}\n`),
    }),
  );
} else if (cmd === "setup") {
  const { runSetup } = await import("../router/setup.ts");
  const { socketPath, stateDir } = await import("../shared/paths.ts");
  process.exit(
    await runSetup({
      stateDir: stateDir(process.env),
      socketPath: socketPath(process.env),
      out: console.log,
      // One line from stdin; a non-TTY stdin or EOF counts as no.
      confirm: async () => {
        if (!process.stdin.isTTY) return false;
        for await (const line of console)
          return /^(s|si|sì|y|yes)$/i.test(line.trim());
        return false;
      },
    }),
  );
} else {
  process.stderr.write(`Unknown command: ${cmd}\n\n${USAGE}`);
  process.exit(2);
}
