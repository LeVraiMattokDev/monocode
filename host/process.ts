import { createReadStream } from "node:fs";
import {
  access,
  copyFile,
  link,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  readlink,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  extname,
  join,
  resolve,
  sep,
} from "node:path";
import type { RemoteProvider } from "../src/features/connections/model/protocol";

/**
 * npm packages behind a Windows `.cmd` shim. The entry point comes from the
 * package's own `bin` field; the fallbacks cover packages without one.
 */
const npmPackages: Record<string, { name: string; fallbacks: string[] }> = {
  codex: { name: "@openai/codex", fallbacks: ["bin/codex.js"] },
  claude: { name: "@anthropic-ai/claude-code", fallbacks: ["cli.js"] },
  gemini: {
    name: "@google/gemini-cli",
    fallbacks: ["bundle/gemini.js", "dist/index.js"],
  },
};

async function npmEntry(directory: string, provider: string): Promise<string> {
  const pkg = npmPackages[provider];
  if (!pkg) throw new Error("Unsupported Windows provider launcher");
  const root = join(directory, "node_modules", ...pkg.name.split("/"));
  let declared: string | undefined;
  try {
    const manifest = JSON.parse(
      await readFile(join(root, "package.json"), "utf8"),
    ) as { bin?: unknown };
    const bin = manifest.bin;
    if (typeof bin === "string") declared = bin;
    else if (bin && typeof bin === "object") {
      const named = (bin as Record<string, unknown>)[provider];
      if (typeof named === "string") declared = named;
    }
  } catch {
    // No readable manifest: try the known layouts.
  }
  for (const relative of [declared, ...pkg.fallbacks]) {
    if (!relative) continue;
    const entry = resolve(root, relative);
    // A manifest must not point the host outside its own package.
    if (!entry.startsWith(root + sep)) continue;
    try {
      if ((await stat(entry)).isFile()) return entry;
    } catch {
      // Try the next layout.
    }
  }
  throw new Error("Missing npm provider entry point");
}

const binaryNames: Record<RemoteProvider, string[]> = {
  codex: ["codex"],
  claude: ["claude"],
  cursor: ["cursor-agent", "agent"],
  grok: ["grok"],
  opencode: ["opencode"],
  pi: ["pi-coding-agent", "pi"],
  omp: ["omp"],
  fx: ["fx"],
  hermes: ["hermes"],
  antigravity: ["agy_acp_server.par"],
  devin: ["devin"],
  gemini: ["gemini"],
};

const providerDirectories = (provider: RemoteProvider): string[] => {
  const home = homedir();
  const extra: Partial<Record<RemoteProvider, string[]>> = {
    claude: [
      join(home, ".claude", "local"),
      join(home, ".local", "share", "claude"),
    ],
    grok: [join(home, ".grok", "bin")],
    opencode: [join(home, ".opencode", "bin")],
    fx: [join(home, ".fx", "bin")],
    hermes: [
      join(home, ".hermes", "hermes-agent", "venv", "bin"),
      join(home, ".hermes", "hermes-agent", ".venv", "bin"),
    ],
    antigravity: [join(home, ".local", "share", "agy-acp")],
    devin: [
      process.platform === "win32"
        ? join(
            process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"),
            "devin",
            "cli",
            "bin",
          )
        : join(home, ".local", "bin"),
    ],
  };
  return [
    ...new Set([
      ...(process.env.PATH ?? "").split(delimiter),
      join(home, ".local", "bin"),
      join(home, ".npm-global", "bin"),
      join(home, ".cargo", "bin"),
      join(home, "n", "bin"),
      join(home, ".bun", "bin"),
      ...(extra[provider] ?? []),
      ...(process.platform === "win32"
        ? [join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "npm")]
        : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/snap/bin"]),
    ]),
  ];
};

/** Verify that an ambiguous launcher name belongs to requested provider. */
async function matchesProvider(
  candidate: string,
  provider: RemoteProvider,
  name: string,
): Promise<boolean> {
  if (provider === "cursor" && name === "agent") {
    try {
      if ((await readlink(candidate)).toLowerCase().includes("cursor-agent"))
        return true;
    } catch {
      /* not a symlink */
    }
    return fileContains(candidate, ["cursor-agent"], 64 * 1024);
  }
  if (provider === "pi" && name === "pi") return isPiLaunchCandidate(candidate);
  if (provider === "fx")
    return fileContains(candidate, [
      "vercel-labs/fx",
      "fx_model",
      "createfxagent",
      "fx acp",
    ]);
  return true;
}

/** Scan file content for any marker, stopping after optional byte limit. */
async function fileContains(
  path: string,
  markers: string[],
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<boolean> {
  let read = 0;
  let carry = "";
  for await (const chunk of createReadStream(path, {
    highWaterMark: 64 * 1024,
  })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const length = Math.min(bytes.length, maxBytes - read);
    const text = (
      carry + bytes.subarray(0, length).toString("latin1")
    ).toLowerCase();
    if (markers.some((marker) => text.includes(marker))) return true;
    carry = text.slice(-64);
    read += length;
    if (read >= maxBytes) break;
  }
  return false;
}

/** Marker strings that identify a Pi coding agent install. */
const PI_MARKERS = [
  "pi-coding-agent",
  "@earendil-works/pi",
  "@mariozechner/pi-coding-agent",
  "pi_coding_agent",
];

const PI_PACKAGE_NAMES = new Set([
  "@earendil-works/pi-coding-agent",
  "@mariozechner/pi-coding-agent",
]);

/**
 * npm's bin launcher for pi is a thin `#!/usr/bin/env node` stub whose only
 * job is to `createRequire(...)("./cli-runtime.js")` — the marker strings live
 * megabytes deeper in `dist/bundle/chunks/*.js`, past any reasonable head
 * scan. Identify the enclosing package instead: resolve symlinks (npm bins
 * symlink into `lib/node_modules/<pkg>/...`), then walk up to the nearest
 * `package.json` and check its exact `name` against supported Pi packages.
 */
async function isPiLaunchCandidate(candidate: string): Promise<boolean> {
  if (await fileContains(candidate, PI_MARKERS, 64 * 1024)) return true;
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    return false;
  }
  let dir = dirname(real);
  // A scoped package's package.json sits two directories up from a nested
  // bin/script; a few hops bound the walk without leaving the package.
  for (let hop = 0; hop < 6; hop += 1) {
    const manifest = join(dir, "package.json");
    try {
      const pkg = JSON.parse(await readFile(manifest, "utf8")) as {
        name?: string;
      };
      const name = pkg.name?.toLowerCase();
      return name !== undefined && PI_PACKAGE_NAMES.has(name);
    } catch {
      /* not a package root; keep walking */
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

/** Resolve executable launcher for remote provider without running it. */
export async function resolveProvider(
  provider: RemoteProvider,
): Promise<string> {
  const windows = process.platform === "win32";
  if (windows && provider === "antigravity")
    throw new Error("Antigravity ACP is not available on Windows");
  for (const directory of providerDirectories(provider)) {
    if (!directory) continue;
    for (const name of binaryNames[provider]) {
      for (const extension of windows
        ? [".exe", ".cmd", ".bat", ".com"]
        : [""]) {
        const candidate = join(
          directory.replace(/^"|"$/g, ""),
          name + extension,
        );
        try {
          await access(candidate, windows ? constants.F_OK : constants.X_OK);
          if (!(await stat(candidate)).isFile()) continue;
          await providerLaunch(candidate, []);
          if (!(await matchesProvider(candidate, provider, name))) continue;
          return candidate;
        } catch {
          /* try the next installed launcher */
        }
      }
    }
  }
  throw new Error(
    `${provider} is not installed on this host or is missing from its PATH. Install its native CLI or standard npm package.`,
  );
}

/** npm's Windows .cmd wrappers cannot be spawned directly. Run their known
 * package entry point with the bundled Node, preserving argv without a shell.
 * Custom .cmd/.bat wrappers are deliberately not interpreted as shell text. */
/** True for a Windows executable, by extension or by its `MZ` header. */
async function isNativeEntry(entry: string): Promise<boolean> {
  const extension = extname(entry).toLowerCase();
  if ([".exe", ".com"].includes(extension)) return true;
  if ([".js", ".cjs", ".mjs"].includes(extension)) return false;
  const handle = await open(entry, "r");
  try {
    const header = Buffer.alloc(2);
    const { bytesRead } = await handle.read(header, 0, 2, 0);
    return bytesRead === 2 && header.toString("latin1") === "MZ";
  } finally {
    await handle.close();
  }
}

/**
 * Windows starts a program only under an executable extension: asked for
 * `bin/claude`, Node tries `bin/claude.com` and `bin/claude.exe` and never the
 * file itself. A native entry without `.exe`/`.com` therefore runs through a
 * twin that has one: a hard link beside it, so the program still finds the
 * files shipped next to it, or a copy when the package folder is read-only.
 */
async function spawnableNative(entry: string, cache: string): Promise<string> {
  if ([".exe", ".com"].includes(extname(entry).toLowerCase())) return entry;
  const source = await stat(entry);
  const current = async (twin: string) => {
    try {
      const found = await stat(twin);
      // A hard link shares both; a copy is stamped with them below. Either
      // way a package update, which replaces the entry, shows up here.
      return (
        found.isFile() &&
        found.size === source.size &&
        Math.abs(found.mtimeMs - source.mtimeMs) < 2
      );
    } catch {
      return false;
    }
  };
  const copy = async (twin: string) => {
    await copyFile(entry, twin);
    await utimes(twin, source.atime, source.mtime);
  };
  const name = `${basename(entry)}.monocode.exe`;
  const hash = (text: string) =>
    createHash("sha256").update(text).digest("hex").slice(0, 16);
  // In the host's folder every build of the entry has its own name: a copy
  // that is still running cannot be replaced on Windows, and never has to be.
  const builds = join(cache, hash(entry));
  const build = hash(`${source.size}:${source.mtimeMs}`);
  const places: [string, ((twin: string) => Promise<void>)[]][] = [
    [join(dirname(entry), name), [(twin) => link(entry, twin), copy]],
    [join(builds, build, name), [copy]],
  ];
  let failure: unknown;
  for (const [twin, makers] of places) {
    if (await current(twin)) return twin;
    for (const make of makers) {
      // Built under a private name and moved into place in one step, so two
      // turns starting together never see, or run, a half-written file.
      const draft = `${twin}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(twin), { recursive: true });
        await make(draft);
        await rename(draft, twin);
        if (await current(twin)) {
          if (twin.startsWith(builds)) void dropOtherBuilds(builds, build);
          return twin;
        }
      } catch (error) {
        failure = error;
        await rm(draft, { force: true }).catch(() => undefined);
        // Another turn may have put the same twin there meanwhile.
        if (await current(twin)) return twin;
      }
    }
  }
  throw new Error(
    `Cannot prepare ${entry} to run on Windows: ${failure instanceof Error ? failure.message : String(failure)}`,
  );
}

/** Removes copies of earlier builds; one still running stays until later. */
async function dropOtherBuilds(builds: string, keep: string): Promise<void> {
  for (const other of await readdir(builds).catch(() => [])) {
    if (other === keep) continue;
    await rm(join(builds, other), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

export async function providerLaunch(
  command: string,
  args: string[],
  platform = process.platform,
  launcherCache = join(homedir(), ".monocode-host", "launchers"),
): Promise<{ command: string; args: string[] }> {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const provider = basename(command, extname(command)).toLowerCase();
    const entry = await npmEntry(dirname(command), provider);
    // Packages may ship a native binary (Claude Code declares
    // bin/claude.exe); only scripts go through Node.
    if (await isNativeEntry(entry))
      return { command: await spawnableNative(entry, launcherCache), args };
    return { command: process.execPath, args: [entry, ...args] };
  }
  if (/\.(cjs|mjs|js)$/i.test(command))
    return { command: process.execPath, args: [command, ...args] };
  return { command, args };
}
