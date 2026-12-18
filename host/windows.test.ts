import { afterEach, expect, it } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { providerLaunch } from "./process";
import {
  powershell,
  powershellArgs,
  powershellEnvironment,
  powershellErrorText,
  psQuote,
  protectWindowsDirectory,
  runPowerShell,
  windowsTaskScript,
} from "./windows";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), "monocode-win-test-"));
  directories.push(dir);
  return dir;
};

it("runs npm provider entry points directly with literal arguments and bundled Node", async () => {
  const directory = temporary();
  const entry = join(directory, "node_modules/@openai/codex/bin/codex.js");
  mkdirSync(join(directory, "node_modules/@openai/codex/bin"), {
    recursive: true,
  });
  writeFileSync(entry, "console.log(JSON.stringify(process.argv.slice(2)))");
  const args = [
    "path with spaces",
    "a&b",
    "a|b",
    "%USERPROFILE%",
    "$(whoami)",
    'a"b',
    "line\nbreak",
  ];
  const launch = await providerLaunch(
    join(directory, "codex.cmd"),
    args,
    "win32",
  );
  expect(launch.command).toBe(process.execPath);
  expect(
    JSON.parse(execFileSync(launch.command, launch.args, { encoding: "utf8" })),
  ).toEqual(args);
  await expect(
    providerLaunch(join(directory, "unknown.cmd"), args, "win32"),
  ).rejects.toThrow("Unsupported");
});

it("runs the entry point the Gemini CLI package declares", async () => {
  // @google/gemini-cli 0.74 ships `bin: { gemini: "bundle/gemini.js" }`.
  const directory = temporary();
  const root = join(directory, "node_modules/@google/gemini-cli");
  mkdirSync(join(root, "bundle"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "@google/gemini-cli",
      bin: { gemini: "bundle/gemini.js" },
    }),
  );
  writeFileSync(join(root, "bundle/gemini.js"), "");
  await expect(
    providerLaunch(join(directory, "gemini.cmd"), ["--acp"], "win32"),
  ).resolves.toEqual({
    command: process.execPath,
    args: [join(root, "bundle/gemini.js"), "--acp"],
  });
});

it("runs a native entry point directly instead of through Node", async () => {
  // @anthropic-ai/claude-code 2.1 declares `bin: { claude: "bin/claude.exe" }`.
  const directory = temporary();
  const root = join(directory, "node_modules/@anthropic-ai/claude-code");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ bin: { claude: "bin/claude.exe" } }),
  );
  writeFileSync(join(root, "bin/claude.exe"), "MZ\x90\x00native");
  await expect(
    providerLaunch(join(directory, "claude.cmd"), ["-p", "hi"], "win32"),
  ).resolves.toEqual({
    command: join(root, "bin/claude.exe"),
    args: ["-p", "hi"],
  });

  // A script entry still runs through Node.
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ bin: { claude: "cli.js" } }),
  );
  writeFileSync(join(root, "cli.js"), "");
  await expect(
    providerLaunch(join(directory, "claude.cmd"), [], "win32"),
  ).resolves.toEqual({
    command: process.execPath,
    args: [join(root, "cli.js")],
  });
});

/** A package whose `bin` is a native program without an extension. */
function extensionlessPackage(binary: string | Buffer, mode = 0o755) {
  const directory = temporary();
  const root = join(directory, "node_modules/@anthropic-ai/claude-code");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ bin: { claude: "bin/claude" } }),
  );
  const entry = join(root, "bin/claude");
  if (typeof binary === "string" && existsSync(binary))
    copyFileSync(binary, entry);
  else writeFileSync(entry, binary);
  chmodSync(entry, mode);
  return { shim: join(directory, "claude.cmd"), root, entry };
}

/** Starts a launch the way provider-guard.mjs does and collects its output. */
function run(launch: { command: string; args: string[] }) {
  return new Promise<{ code: number | null; stdout: string }>(
    (resolve, reject) => {
      const child = spawn(launch.command, launch.args, {
        stdio: "pipe",
        windowsHide: true,
      });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout }));
      child.stdin.end();
    },
  );
}

it("gives a native entry without an extension a name Windows can start", async () => {
  const { shim, root, entry } = extensionlessPackage("MZ\x90\x00native");
  const cache = temporary();
  const launch = await providerLaunch(shim, ["-p", "hi"], "win32", cache);
  // Node on Windows never tries `bin/claude` itself, only `.com` and `.exe`.
  expect(launch).toEqual({
    command: join(root, "bin/claude.monocode.exe"),
    args: ["-p", "hi"],
  });
  expect(readFileSync(launch.command, "utf8")).toBe("MZ\x90\x00native");
  // Beside the entry, so the program still finds the files shipped with it.
  expect(statSync(launch.command).ino).toBe(statSync(entry).ino);

  // A package update replaces the entry: the twin must follow it.
  rmSync(entry);
  writeFileSync(entry, "MZ\x90\x00updated-build");
  utimesSync(entry, new Date(), new Date(Date.now() + 60_000));
  const updated = await providerLaunch(shim, [], "win32", cache);
  expect(readFileSync(updated.command, "utf8")).toBe("MZ\x90\x00updated-build");
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "copies the native entry to the host's own folder when the package is read-only",
  async () => {
    const { shim, root, entry } = extensionlessPackage("MZ\x90\x00native");
    const cache = temporary();
    chmodSync(join(root, "bin"), 0o555);
    try {
      const launch = await providerLaunch(shim, [], "win32", cache);
      expect(launch.command.startsWith(cache)).toBe(true);
      expect(launch.command.endsWith("claude.monocode.exe")).toBe(true);
      expect(readFileSync(launch.command, "utf8")).toBe("MZ\x90\x00native");
      // Reused on the next turn instead of copied again.
      const again = await providerLaunch(shim, [], "win32", cache);
      expect(again.command).toBe(launch.command);
      // A replaced entry is copied again.
      chmodSync(join(root, "bin"), 0o755);
      rmSync(entry);
      writeFileSync(entry, "MZ\x90\x00updated-build");
      utimesSync(entry, new Date(), new Date(Date.now() + 60_000));
      chmodSync(join(root, "bin"), 0o555);
      const updated = await providerLaunch(shim, [], "win32", cache);
      expect(readFileSync(updated.command, "utf8")).toBe(
        "MZ\x90\x00updated-build",
      );
      // Under a new name: the earlier copy may still be running, and
      // Windows would refuse to replace it.
      expect(updated.command).not.toBe(launch.command);
      // Turns that start together all get the finished file.
      rmSync(cache, { recursive: true, force: true });
      const together = await Promise.all(
        Array.from({ length: 8 }, () =>
          providerLaunch(shim, [], "win32", cache),
        ),
      );
      expect(new Set(together.map((entry) => entry.command)).size).toBe(1);
      expect(readFileSync(together[0]!.command, "utf8")).toBe(
        "MZ\x90\x00updated-build",
      );
    } finally {
      chmodSync(join(root, "bin"), 0o755);
    }
  },
);

// The real thing: an actual Windows program stored without an extension.
// Spawning `bin/claude` as it is fails there, which is the reviewed bug.
it.runIf(process.platform === "win32")(
  "starts a native entry without an extension on Windows",
  async () => {
    const { shim, entry } = extensionlessPackage(process.execPath);
    await expect(run({ command: entry, args: ["--version"] })).rejects.toThrow(
      /ENOENT/,
    );
    const launch = await providerLaunch(
      shim,
      [
        "-e",
        "console.log('launched ' + process.argv.slice(1).join(' '))",
        "a b",
      ],
      "win32",
      temporary(),
    );
    await expect(run(launch)).resolves.toEqual({
      code: 0,
      stdout: "launched a b\n",
    });
  },
);

// Off Windows the same path is still started for real: a file that begins
// with `MZ` and that this system can run (the shell reads it as a script).
it.skipIf(process.platform === "win32")(
  "starts what it returns for a native entry without an extension",
  async () => {
    const { shim } = extensionlessPackage('MZ=1\necho "launched $1"\n');
    const launch = await providerLaunch(shim, ["a b"], "win32", temporary());
    expect(launch.command.endsWith(".exe")).toBe(true);
    await expect(run(launch)).resolves.toEqual({
      code: 0,
      stdout: "launched a b\n",
    });
  },
);

it("falls back to older Gemini CLI layouts without a manifest", async () => {
  const directory = temporary();
  const entry = join(
    directory,
    "node_modules/@google/gemini-cli/dist/index.js",
  );
  mkdirSync(join(directory, "node_modules/@google/gemini-cli/dist"), {
    recursive: true,
  });
  writeFileSync(entry, "");
  await expect(
    providerLaunch(join(directory, "gemini.cmd"), ["--acp"], "win32"),
  ).resolves.toEqual({ command: process.execPath, args: [entry, "--acp"] });
});

it("ignores a package bin that points outside the package", async () => {
  const directory = temporary();
  const root = join(directory, "node_modules/@google/gemini-cli");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(directory, "evil.js"), "");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ bin: { gemini: "../../../evil.js" } }),
  );
  await expect(
    providerLaunch(join(directory, "gemini.cmd"), ["--acp"], "win32"),
  ).rejects.toThrow("Missing npm provider entry point");
});

it("uses an unlimited, unelevated per-user task and preserves literal paths", () => {
  const options = {
    directory: "C:\\Users\\Nick's $PC\\.monocode-host",
    executable: "C:\\Runtime\\node.exe",
    entry: "C:\\Runtime\\host.mjs",
    port: 3774,
  };
  const script = windowsTaskScript(options, "C:\\bin;C:\\User's tools");
  expect(script).toContain("-LogonType Interactive -RunLevel Limited");
  expect(script).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero)");
  expect(script).toContain("-MultipleInstances IgnoreNew");
  expect(script).not.toMatch(
    /Stop-ScheduledTask|Unregister-ScheduledTask|S4U|RunLevel Highest/,
  );
  expect(psQuote("Nick's $PC")).toBe("'Nick''s $PC'");
  expect(
    Buffer.from(powershellArgs("$x = '日本語'").at(-1)!, "base64").toString(
      "utf16le",
    ),
  ).toBe("$x = '日本語'");
});

it("keeps only the text of a PowerShell error written as CLIXML", () => {
  const privilege =
    "The process does not possess the 'SeSecurityPrivilege' privilege which is required for this operation.";
  expect(
    powershellErrorText(
      `#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN><MS><PR N="Record"><AV>Preparing modules for first use.</AV></PR></MS></Obj></Objs>${privilege}\r\n`,
    ),
  ).toBe(privilege);
  expect(powershellErrorText("Access denied.\r\n")).toBe("Access denied.");
});

it.skipIf(process.platform !== "win32")(
  "protects Windows credentials and reuses only this user's unlimited task",
  async () => {
    const directory = temporary();
    await protectWindowsDirectory(directory);
    writeFileSync(join(directory, "credential.json"), "secret");
    const acl = JSON.parse(
      await runPowerShell(`
$acl = Get-Acl -LiteralPath ${psQuote(directory)}
$file = Get-Acl -LiteralPath ${psQuote(join(directory, "credential.json"))}
@{ protected = $acl.AreAccessRulesProtected; owner = $acl.Owner; rules = @($file.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }) } | ConvertTo-Json -Compress
`),
    );
    expect(acl.protected).toBe(true);
    expect(acl.rules).not.toContain("S-1-1-0");
    expect(acl.rules).not.toContain("S-1-5-32-545");
    // Use the real ScheduledTasks constructors but never register a task in the
    // developer's account. Capture the resulting definition for assertions.
    const options = {
      directory,
      port: 3774,
      executable: process.execPath,
      entry: join(directory, "host.mjs"),
    };
    const result = JSON.parse(
      await runPowerShell(`
$script:registeredTask = $null
$script:registrations = 0
$script:starts = 0
function Get-ScheduledTask { param($TaskName, $ErrorAction) return $script:registeredTask }
function Register-ScheduledTask {
  param($TaskName, $Action, $Principal, $Trigger, $Settings, $Description)
  $script:registrations++
  $script:registeredTask = [PSCustomObject]@{ Principal = $Principal }
  @{ user = $Principal.UserId; sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; logon = $Principal.LogonType.ToString(); limit = $Settings.ExecutionTimeLimit; instances = $Settings.MultipleInstances.ToString(); action = $Action.Arguments } | ConvertTo-Json -Compress | Set-Content -LiteralPath ${psQuote(join(directory, "task.json"))}
}
function Start-ScheduledTask { param($TaskName) $script:starts++ }
${windowsTaskScript(options, process.env.PATH ?? "")}
${windowsTaskScript(options, process.env.PATH ?? "")}
$definition = Get-Content -LiteralPath ${psQuote(join(directory, "task.json"))} -Raw | ConvertFrom-Json
$script:registeredTask = [PSCustomObject]@{ Principal = [PSCustomObject]@{ UserId = 'S-1-5-18' } }
$rejected = $false
try {
  ${windowsTaskScript(options, process.env.PATH ?? "")}
} catch {
  if ($_.Exception.Message -notlike '*different user*') { throw }
  $rejected = $true
}
@{ definition = $definition; registrations = $script:registrations; starts = $script:starts; rejected = $rejected; userSid = if ($definition.user -match '^S-1-') { $definition.user } else { ([Security.Principal.NTAccount]::new($definition.user)).Translate([Security.Principal.SecurityIdentifier]).Value } } | ConvertTo-Json -Compress
`),
    );
    expect(result.userSid).toBe(result.definition.sid);
    expect(result.registrations).toBe(1);
    expect(result.starts).toBe(2);
    expect(result.rejected).toBe(true);
    expect(["Interactive", "3"]).toContain(result.definition.logon);
    expect(result.definition.limit).toBe("PT0S");
    expect(["IgnoreNew", "2"]).toContain(result.definition.instances);
    expect(result.definition.action).toContain("-EncodedCommand");
  },
  // Three sequential PowerShell calls each have their own 30s process timeout.
  // Leave room for all three to settle before test teardown removes their files.
  100_000,
);

it.skipIf(process.platform !== "win32")(
  "parses the Windows bootstrap with Windows PowerShell",
  () => {
    const script = readFileSync("src-tauri/src/remote_bootstrap.ps1", "utf8")
      .replace("@@VERSION@@", "'test'")
      .replace("@@RELEASE@@", "'https://example.invalid'")
      .replace("@@ACL@@", readFileSync("host/windows-acl.ps1", "utf8"));
    const file = join(temporary(), "bootstrap.ps1");
    writeFileSync(file, script);
    const result = execFileSync(
      powershell(),
      powershellArgs(
        `$tokens = $null; $errors = $null; $null = [Management.Automation.Language.Parser]::ParseFile(${psQuote(file)}, [ref] $tokens, [ref] $errors); if ($errors.Count) { $errors | Out-String | Write-Output; exit 1 }`,
      ),
      { encoding: "utf8", env: powershellEnvironment() },
    );
    expect(result).toBe("");
  },
);
