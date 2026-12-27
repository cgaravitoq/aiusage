import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { install } from "./install";
import { collectorPaths } from "./paths";

const execPath = "/opt/bun/bin/bun";
const cliPath = "/repo/packages/collector/src/cli.ts";
const bunxCliPath =
  "/private/var/folders/test/cache/T/bunx-501-@cgaravitoq/aiusage@latest/node_modules/@cgaravitoq/aiusage/src/cli.ts";
const cacheCliPath =
  "/tmp/aiusage-bun/install/cache/@cgaravitoq/aiusage/src/cli.ts";
const machineZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

const homes: string[] = [];

const makeHome = async (prefix = "aiusage-install-"): Promise<string> => {
  const home = await mkdtemp(join(tmpdir(), prefix));
  homes.push(home);
  return home;
};

const plistFor = (
  home: string,
): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.aiusage.collector</string>
  <key>ProgramArguments</key>
  <array>
    <string>${execPath}</string>
    <string>${cliPath}</string>
    <string>collect</string>
  </array>
  <key>StartInterval</key>
  <integer>900</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${home}/Library/Logs/aiusage/aiusage.log</string>
  <key>StandardErrorPath</key>
  <string>${home}/Library/Logs/aiusage/aiusage.err.log</string>
</dict>
</plist>
`;

const serviceFor = (): string => `[Unit]
Description=Report local token usage to aiusage

[Service]
Type=oneshot
ExecStart="${execPath}" "${cliPath}" collect
`;

const timerFor = (): string => `[Unit]
Description=Report local token usage to aiusage every fifteen minutes

[Timer]
Unit=aiusage.service
OnBootSec=1min
OnUnitActiveSec=15min

[Install]
WantedBy=timers.target
`;

afterAll(async () => {
  for (const home of homes) {
    await rm(home, { force: true, recursive: true });
  }
});

describe("install", () => {
  it("writes the config and the launch agent", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    const lines: string[] = [];

    const plan = await install({
      cliPath,
      env: { home },
      execPath,
      key: "tmx_secret_value",
      log: (line) => lines.push(line),
      platform: "darwin",
      uid: 501,
      url: "http://localhost:8797",
    });

    expect(plan.configFile).toBe(paths.configFile);
    expect((await stat(paths.configFile)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({
      targets: [{ key: "tmx_secret_value", url: "http://localhost:8797" }],
      timezone: machineZone,
    });
    expect(await readFile(paths.plist, "utf8")).toBe(plistFor(home));
    expect(lines).toEqual([
      `config: ${paths.configFile} (600, key redacted)`,
      "target: http://localhost:8797",
      `schedule: ${paths.plist}`,
      `load: launchctl bootstrap gui/501 ${paths.plist}`,
    ]);
  });

  it("writes the requested timezone into the config", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });

    await install({
      cliPath,
      env: { home },
      execPath,
      key: "tmx_secret_value",
      platform: "darwin",
      timezone: "Europe/Madrid",
      uid: 501,
      url: "http://localhost:8797",
    });

    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({
      targets: [{ key: "tmx_secret_value", url: "http://localhost:8797" }],
      timezone: "Europe/Madrid",
    });
  });

  it("adds a target for a new url and keeps the existing ones", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    const lines: string[] = [];
    const base = {
      cliPath,
      env: { home },
      execPath,
      platform: "darwin" as const,
      uid: 501,
    };
    await install({ ...base, key: "tmx_first", url: "http://localhost:8797" });

    await install({
      ...base,
      key: "otv_second",
      log: (line) => lines.push(line),
      timezone: "Europe/Madrid",
      url: "https://tv.example",
    });

    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({
      targets: [
        { key: "tmx_first", url: "http://localhost:8797" },
        { key: "otv_second", url: "https://tv.example" },
      ],
      timezone: "Europe/Madrid",
    });
    expect(lines.slice(0, 3)).toEqual([
      `config: ${paths.configFile} (600, key redacted)`,
      "target: http://localhost:8797",
      "target: https://tv.example",
    ]);
  });

  it("replaces the key of a url already configured", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    const base = {
      cliPath,
      env: { home },
      execPath,
      platform: "darwin" as const,
      uid: 501,
    };
    await install({ ...base, key: "tmx_first", url: "http://localhost:8797" });
    await install({ ...base, key: "otv_second", url: "https://tv.example" });

    await install({
      ...base,
      key: "tmx_rotated",
      url: "http://localhost:8797",
    });

    expect(
      JSON.parse(await readFile(paths.configFile, "utf8")).targets,
    ).toEqual([
      { key: "otv_second", url: "https://tv.example" },
      { key: "tmx_rotated", url: "http://localhost:8797" },
    ]);
  });

  it("keeps one target when a url gets a trailing slash", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    const base = {
      cliPath,
      env: { home },
      execPath,
      platform: "darwin" as const,
      uid: 501,
    };
    await install({ ...base, key: "tmx_first", url: "https://tv.example" });
    await install({ ...base, key: "tmx_second", url: "https://tv.example/" });

    expect(
      JSON.parse(await readFile(paths.configFile, "utf8")).targets,
    ).toEqual([{ key: "tmx_second", url: "https://tv.example" }]);
  });

  it.each([
    { targets: [{ key: "tmx_first", url: "https://a.example" }] },
    { key: "tmx_first", url: "https://a.example" },
  ])("keeps the saved timezone on a reinstall without one", async (stored) => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(
      paths.configFile,
      JSON.stringify({ ...stored, timezone: "Asia/Tokyo" }),
    );

    await install({
      cliPath,
      env: { home },
      execPath,
      key: "tmx_rotated",
      platform: "darwin",
      uid: 501,
      url: "https://a.example",
    });

    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({
      targets: [{ key: "tmx_rotated", url: "https://a.example" }],
      timezone: "Asia/Tokyo",
    });
  });

  it("prefers the requested timezone over the saved one", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    const base = {
      cliPath,
      env: { home },
      execPath,
      key: "tmx_secret_value",
      platform: "darwin" as const,
      uid: 501,
      url: "https://a.example",
    };
    await install({ ...base, timezone: "Asia/Tokyo" });

    await install({ ...base, timezone: "Europe/Madrid" });

    expect(JSON.parse(await readFile(paths.configFile, "utf8")).timezone).toBe(
      "Europe/Madrid",
    );
  });

  it("stores the canonical spelling of a non-machine zone", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });

    await install({
      cliPath,
      env: { home },
      execPath,
      key: "tmx_secret_value",
      platform: "darwin",
      timezone: "america/los_angeles",
      uid: 501,
      url: "http://localhost:8797",
    });

    expect(JSON.parse(await readFile(paths.configFile, "utf8")).timezone).toBe(
      "America/Los_Angeles",
    );
  });

  it("refuses an invalid timezone without writing anything", async () => {
    const home = await makeHome();

    await expect(
      install({
        cliPath,
        env: { home },
        execPath,
        key: "tmx_secret_value",
        platform: "darwin",
        timezone: "Mars/Olympus",
        uid: 501,
        url: "http://localhost:8797",
      }),
    ).rejects.toThrow(/invalid timezone: Mars\/Olympus/);

    expect(await readdir(home)).toEqual([]);
  });

  it("refuses to install over a config it cannot parse", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, "{");

    await expect(
      install({
        cliPath,
        env: { home },
        execPath,
        key: "tmx_secret_value",
        platform: "darwin",
        uid: 501,
        url: "https://c.example",
      }),
    ).rejects.toThrow(`could not parse aiusage config at ${paths.configFile}:`);

    expect(await readFile(paths.configFile, "utf8")).toBe("{");
  });

  it("keeps every stored target when the config timezone is refused", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(
      paths.configFile,
      JSON.stringify({
        targets: [
          { key: "tmx_a", url: "https://a.example" },
          { key: "tmx_b", url: "https://b.example" },
        ],
        timezone: "Mars/Olympus",
      }),
    );
    const before = await readFile(paths.configFile, "utf8");

    await expect(
      install({
        cliPath,
        env: { home },
        execPath,
        key: "tmx_c",
        platform: "darwin",
        uid: 501,
        url: "https://c.example",
      }),
    ).rejects.toThrow(
      `invalid aiusage config at ${paths.configFile}: timezone: invalid timezone`,
    );

    expect(await readFile(paths.configFile, "utf8")).toBe(before);
    expect(JSON.parse(before).targets).toEqual([
      { key: "tmx_a", url: "https://a.example" },
      { key: "tmx_b", url: "https://b.example" },
    ]);
  });

  it("prints the systemd load command without running it", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    const lines: string[] = [];

    await install({
      cliPath,
      env: { home },
      execPath,
      key: "tmx_secret_value",
      log: (line) => lines.push(line),
      platform: "linux",
      url: "http://localhost:8797",
    });

    expect(await readFile(paths.service, "utf8")).toBe(serviceFor());
    expect(await readFile(paths.timer, "utf8")).toBe(timerFor());
    expect(lines).toEqual([
      `config: ${paths.configFile} (600, key redacted)`,
      "target: http://localhost:8797",
      `schedule: ${paths.service}`,
      `schedule: ${paths.timer}`,
      "load: systemctl --user enable --now aiusage.timer",
    ]);
  });

  it("writes the units under XDG_CONFIG_HOME and prints that unit name", async () => {
    const home = await makeHome();
    const xdgConfigHome = join(home, "xdg");
    const lines: string[] = [];
    const paths = collectorPaths({ home, xdgConfigHome });

    const plan = await install({
      cliPath,
      env: { home, xdgConfigHome },
      execPath,
      key: "tmx_secret_value",
      log: (line) => lines.push(line),
      platform: "linux",
      url: "http://localhost:8797",
    });

    expect(paths.service).toBe(`${home}/xdg/systemd/user/aiusage.service`);
    expect(paths.timer).toBe(`${home}/xdg/systemd/user/aiusage.timer`);
    expect(plan.files.map((file) => file.path)).toEqual([
      paths.service,
      paths.timer,
    ]);
    expect(await readFile(paths.timer, "utf8")).toBe(timerFor());
    expect(lines.at(-1)).toBe(
      `load: systemctl --user enable --now ${basename(paths.timer)}`,
    );
  });

  it("quotes a plist path a shell would split", async () => {
    const home = await makeHome("aiusage-esc-&<>-");
    const lines: string[] = [];
    const paths = collectorPaths({ home });

    await install({
      cliPath,
      env: { home },
      execPath,
      key: "tmx_secret_value",
      log: (line) => lines.push(line),
      platform: "darwin",
      uid: 501,
      url: "http://localhost:8797",
    });

    expect(lines.at(-1)).toBe(
      `load: launchctl bootstrap gui/501 '${paths.plist}'`,
    );
  });

  it("warns when the unit lands outside the systemd load path", async () => {
    const home = await makeHome();
    const aiusageHome = join(home, "tmhome");
    const lines: string[] = [];

    await install({
      cliPath,
      dryRun: true,
      env: { home, aiusageHome },
      execPath,
      key: "tmx_secret_value",
      log: (line) => lines.push(line),
      platform: "linux",
      url: "http://localhost:8797",
    });

    expect(lines).toContain(
      `warning: systemd will not read units from ${aiusageHome}/.config/systemd/user; it reads them from ${home}/.config/systemd/user`,
    );
  });

  it("escapes the metacharacters of a scheduled path in the plist and the unit", async () => {
    const home = await makeHome("aiusage-esc-&<>-");
    const nastyExecPath = String.raw`/opt/bun & <> % $ " \n/bin/bun`;
    const nastyCliPath = String.raw`/opt/pkg & <> % $ " \n/cli.ts`;
    const base = {
      env: { home },
      execPath: nastyExecPath,
      key: "tmx_secret_value",
      url: "http://localhost:8797",
    };

    await install({
      ...base,
      cliPath: nastyCliPath,
      platform: "darwin",
      uid: 501,
    });
    const plist = await readFile(
      join(home, "Library", "LaunchAgents", "dev.aiusage.collector.plist"),
      "utf8",
    );
    expect(plist).toContain(
      String.raw`<string>/opt/bun &amp; &lt;&gt; % $ " \n/bin/bun</string>`,
    );
    expect(plist).not.toContain(
      String.raw`<string>/opt/bun & <> % $ " \n/bin/bun</string>`,
    );
    expect(plist).toContain(
      String.raw`<string>/opt/pkg &amp; &lt;&gt; % $ " \n/cli.ts</string>`,
    );
    expect(plist).toContain(
      `<string>${home
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")}/Library/Logs/aiusage/aiusage.log</string>`,
    );

    await install({ ...base, cliPath: nastyCliPath, platform: "linux" });
    const service = await readFile(
      join(home, ".config", "systemd", "user", "aiusage.service"),
      "utf8",
    );
    expect(service).toContain(
      String.raw`ExecStart="/opt/bun & <> %% $$ \" \\n/bin/bun" "/opt/pkg & <> %% $$ \" \\n/cli.ts" collect`,
    );
  });

  it("prints the files without writing them on a dry run", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    const lines: string[] = [];

    await install({
      cliPath,
      dryRun: true,
      env: { home },
      execPath,
      key: "tmx_secret_value",
      log: (line) => lines.push(line),
      platform: "darwin",
      uid: 501,
      url: "http://localhost:8797",
    });

    expect(await readdir(home)).toEqual([]);
    expect(lines).toEqual([
      `config: ${paths.configFile} (600, key redacted)`,
      "target: http://localhost:8797",
      `schedule: ${paths.plist}`,
      `--- ${paths.plist} ---`,
      plistFor(home).trimEnd(),
      `load: launchctl bootstrap gui/501 ${paths.plist}`,
    ]);
  });

  it.each([bunxCliPath, cacheCliPath])(
    "refuses to schedule from an ephemeral path",
    async (ephemeralCliPath) => {
      const home = await makeHome();

      await expect(
        install({
          cliPath: ephemeralCliPath,
          env: { home },
          execPath,
          key: "tmx_secret_value",
          platform: "darwin",
          uid: 501,
          url: "http://localhost:8797",
        }),
      ).rejects.toThrow(
        "refusing to schedule from a bunx path; install globally: bun add -g @cgaravitoq/aiusage, then run: aiusage install --url <url> --key <key>",
      );

      expect(await readdir(home)).toEqual([]);
    },
  );

  it.each([bunxCliPath, cacheCliPath])(
    "prints an ephemeral path during a dry run",
    async (ephemeralCliPath) => {
      const home = await makeHome();
      const lines: string[] = [];

      const plan = await install({
        cliPath: ephemeralCliPath,
        dryRun: true,
        env: { home },
        execPath,
        key: "tmx_secret_value",
        log: (line) => lines.push(line),
        platform: "darwin",
        uid: 501,
        url: "http://localhost:8797",
      });

      expect(plan.files[0]?.contents).toContain(ephemeralCliPath);
      expect(lines).toContain(plan.files[0]?.contents.trimEnd());
      expect(await readdir(home)).toEqual([]);
    },
  );

  it("accepts a globally installed path", async () => {
    const home = await makeHome();
    const paths = collectorPaths({ home });
    const globalCliPath =
      "/tmp/aiusage-bun/install/global/node_modules/@cgaravitoq/aiusage/src/cli.ts";

    const plan = await install({
      cliPath: globalCliPath,
      env: { home },
      execPath,
      key: "tmx_secret_value",
      platform: "darwin",
      uid: 501,
      url: "http://localhost:8797",
    });

    expect(plan.files[0]?.path).toBe(paths.plist);
    expect(await readFile(paths.plist, "utf8")).toContain(globalCliPath);
    expect(JSON.parse(await readFile(paths.configFile, "utf8"))).toEqual({
      targets: [{ key: "tmx_secret_value", url: "http://localhost:8797" }],
      timezone: machineZone,
    });
  });

  describe("with a Homebrew Bun", () => {
    const scheduledBun = async (
      prefix: string,
      runningBun: string,
    ): Promise<string> => {
      const plan = await install({
        cliPath,
        dryRun: true,
        env: { home: prefix },
        execPath: runningBun,
        key: "tmx_secret_value",
        log: () => undefined,
        platform: "darwin",
        uid: 501,
        url: "http://localhost:8797",
      });
      return (
        /<array>\s*<string>([^<]+)</.exec(plan.files[0].contents)?.[1] ?? ""
      );
    };

    const writeBun = async (...segments: string[]): Promise<string> => {
      const file = join(...segments);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "");
      return file;
    };

    it("schedules the prefix's bin/bun when it is the running Bun", async () => {
      const prefix = await makeHome();
      const running = await writeBun(prefix, "Cellar/bun/1.5.0/bin/bun");
      await mkdir(join(prefix, "bin"));
      await symlink("../Cellar/bun/1.5.0/bin/bun", join(prefix, "bin/bun"));

      expect(await scheduledBun(prefix, running)).toBe(join(prefix, "bin/bun"));
    });

    it("keeps the Cellar path when bin/bun is another version", async () => {
      const prefix = await makeHome();
      const running = await writeBun(prefix, "Cellar/bun/1.5.0/bin/bun");
      await writeBun(prefix, "Cellar/bun/1.6.0/bin/bun");
      await mkdir(join(prefix, "bin"));
      await symlink("../Cellar/bun/1.6.0/bin/bun", join(prefix, "bin/bun"));

      expect(await scheduledBun(prefix, running)).toBe(running);
    });

    it("keeps the Cellar path when the prefix has no bin/bun", async () => {
      const prefix = await makeHome();
      const running = await writeBun(prefix, "Cellar/bun/1.5.0/bin/bun");

      expect(await scheduledBun(prefix, running)).toBe(running);
    });

    it("keeps a path outside a Cellar", async () => {
      const prefix = await makeHome();
      const running = await writeBun(prefix, "versions/1.5.0/bin/bun");
      await mkdir(join(prefix, "bin"));
      await symlink("../versions/1.5.0/bin/bun", join(prefix, "bin/bun"));

      expect(await scheduledBun(prefix, running)).toBe(running);
    });
  });

  it("refuses a platform it cannot schedule", async () => {
    const home = await makeHome();
    await expect(
      install({
        cliPath,
        env: { home },
        execPath,
        key: "tmx_secret_value",
        platform: "win32",
        url: "http://localhost:8797",
      }),
    ).rejects.toThrow(/unsupported platform: win32/);
  });

  it("refuses a keyless config", async () => {
    const home = await makeHome();
    await expect(
      install({
        cliPath,
        env: { home },
        execPath,
        key: "",
        platform: "darwin",
        url: "http://localhost:8797",
      }),
    ).rejects.toThrow(/key/);
  });
});

describe("collectorPaths", () => {
  it("redirects every path under AIUSAGE_HOME", () => {
    const paths = collectorPaths({
      home: "/tmp/unused",
      aiusageHome: "/tmp/aiusage-p4",
      xdgConfigHome: "/xdg/config",
    });

    expect(paths.configFile).toBe(
      "/tmp/aiusage-p4/.config/aiusage/config.json",
    );
    expect(paths.plist).toBe(
      "/tmp/aiusage-p4/Library/LaunchAgents/dev.aiusage.collector.plist",
    );
    expect(paths.stdoutLog).toBe(
      "/tmp/aiusage-p4/Library/Logs/aiusage/aiusage.log",
    );
    expect(paths.stderrLog).toBe(
      "/tmp/aiusage-p4/Library/Logs/aiusage/aiusage.err.log",
    );
    expect(paths.service).toBe(
      "/tmp/aiusage-p4/.config/systemd/user/aiusage.service",
    );
    expect(paths.timer).toBe(
      "/tmp/aiusage-p4/.config/systemd/user/aiusage.timer",
    );
  });

  it("honours XDG_CONFIG_HOME", () => {
    expect(collectorPaths({ home: "/home/u" }).configFile).toBe(
      "/home/u/.config/aiusage/config.json",
    );
    expect(
      collectorPaths({ home: "/home/u", xdgConfigHome: "/xdg" }).configFile,
    ).toBe("/xdg/aiusage/config.json");
  });
});
