import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const scriptsDir = path.resolve(import.meta.dirname, "..", "..", "scripts");
const checkSdk = path.join(scriptsDir, "check-sdk.ps1");
const deploy = path.join(scriptsDir, "deploy.ps1");
const buildScript = path.join(scriptsDir, "build.ps1");
const skip = process.platform !== "win32";
/** Doubles single quotes so a path can sit inside a single-quoted PowerShell string. */
const q = (value: string) => value.replace(/'/g, "''");
let sandbox: string;
let counter = 0;

let stubExe: string;

// The per-user lookup only accepts a real dotnet.exe, so the stubs are real executables. One tiny
// program is compiled per test run (Windows PowerShell's Add-Type) and copied into each fake
// folder. It reads its behaviour from text files next to itself: version.txt (printed for
// --version), versionexit.txt (exit code for --version), stderr.txt (written to stderr for
// --version), exitcode.txt (exit code for every other call, e.g. a build). Any other call appends
// "<its own path> <arguments>" to log.txt next to it.
const stubSource = `
using System;
using System.IO;
public static class Program {
	static string Read(string dir, string name) {
		string file = Path.Combine(dir, name);
		return File.Exists(file) ? File.ReadAllText(file).Trim() : null;
	}
	static string Env() {
		return "NOLOGO=" + Environment.GetEnvironmentVariable("DOTNET_NOLOGO")
			+ " CERT=" + Environment.GetEnvironmentVariable("DOTNET_GENERATE_ASPNET_CERTIFICATE")
			+ " TOOLS=" + Environment.GetEnvironmentVariable("DOTNET_ADD_GLOBAL_TOOLS_TO_PATH");
	}
	public static int Main(string[] args) {
		string self = System.Reflection.Assembly.GetExecutingAssembly().Location;
		string dir = Path.GetDirectoryName(self);
		if (args.Length == 1 && args[0] == "--version") {
			File.AppendAllText(Path.Combine(dir, "versionlog.txt"), Env() + "\\r\\n");
			string err = Read(dir, "stderr.txt");
			if (err != null) Console.Error.WriteLine(err);
			string version = Read(dir, "version.txt");
			if (version != null) Console.WriteLine(version);
			string vexit = Read(dir, "versionexit.txt");
			return vexit == null ? 0 : int.Parse(vexit);
		}
		File.AppendAllText(Path.Combine(dir, "log.txt"), self + " " + string.Join(" ", args) + " | " + Env() + "\\r\\n");
		string code = Read(dir, "exitcode.txt");
		int exit = code == null ? 0 : int.Parse(code);
		// With writeoutput.txt the stub "builds" like the real build: it writes bin/<cfg>/<tfm>/RevitBridge.dll
		// (content: the Revit folder it was built against) and the <tfm>.revit-api.txt record next to it.
		// A FAIL_BUILD file inside the Revit folder makes the build fail without writing anything.
		if (exit == 0 && File.Exists(Path.Combine(dir, "writeoutput.txt"))) {
			string project = null, config = "Debug", tfm = null, api = null;
			for (int i = 0; i < args.Length; i++) {
				if (args[i] == "build" && i + 1 < args.Length) project = args[i + 1];
				if (args[i] == "-c" && i + 1 < args.Length) config = args[i + 1];
				if (args[i].StartsWith("-p:TargetFrameworks=")) tfm = args[i].Substring(20);
				if (args[i].StartsWith("-p:RevitApiPath=")) api = args[i].Substring(16);
			}
			if (api != null && File.Exists(Path.Combine(api, "FAIL_BUILD"))) {
				Console.WriteLine("stub: error CS1705 simulated");
				return 1;
			}
			string bin = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(project)), "bin", config);
			string outDir = Path.Combine(bin, tfm);
			Directory.CreateDirectory(Path.Combine(outDir, "compiler"));
			File.WriteAllText(Path.Combine(outDir, "RevitBridge.dll"), "built-for=" + api);
			File.WriteAllText(Path.Combine(outDir, "compiler", "c.dll"), "c");
			File.WriteAllText(Path.Combine(bin, tfm + ".revit-api.txt"), api);
		}
		return exit;
	}
}`;

before(() => {
	sandbox = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "pi-revit-sdk-test-")));
	if (process.platform !== "win32") return;
	const dir = path.join(sandbox, "stub-build");
	mkdirSync(dir, { recursive: true });
	stubExe = path.join(dir, "dotnet.exe");
	const source = path.join(dir, "stub.cs");
	writeFileSync(source, stubSource);
	const script = `Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath '${q(source)}') -OutputAssembly '${q(stubExe)}' -OutputType ConsoleApplication`;
	execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { encoding: "utf8" });
	assert.ok(existsSync(stubExe), "the stub dotnet.exe was not compiled");
});
after(() => { rmSync(sandbox, { recursive: true, force: true }); });

interface StubOptions { versionExit?: number; stderr?: string; exitCode?: number; writeOutput?: boolean; }

/** Creates a folder holding a stub dotnet.exe that prints `version` for --version. */
function stubSdk(folder: string, version: string, options: StubOptions = {}): string {
	mkdirSync(folder, { recursive: true });
	copyFileSync(stubExe, path.join(folder, "dotnet.exe"));
	writeFileSync(path.join(folder, "version.txt"), version);
	if (options.versionExit !== undefined) writeFileSync(path.join(folder, "versionexit.txt"), String(options.versionExit));
	if (options.stderr !== undefined) writeFileSync(path.join(folder, "stderr.txt"), options.stderr);
	if (options.exitCode !== undefined) writeFileSync(path.join(folder, "exitcode.txt"), String(options.exitCode));
	if (options.writeOutput) writeFileSync(path.join(folder, "writeoutput.txt"), "1");
	return folder;
}

function stubLog(folder: string): string[] {
	const file = path.join(folder, "log.txt");
	return existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.length > 0) : [];
}

interface Box { local: string; profile: string; perUser: string; dotnetDir: string; }

function newBox(): Box {
	const root = path.join(sandbox, `box${++counter}`);
	const local = path.join(root, "local");
	const profile = path.join(root, "profile");
	mkdirSync(local, { recursive: true });
	mkdirSync(profile, { recursive: true });
	return { local, profile, perUser: path.join(local, "Microsoft", "dotnet"), dotnetDir: path.join(profile, ".dotnet") };
}

/** Runs a PowerShell snippet after dot-sourcing check-sdk.ps1 in a minimal environment; returns stdout lines. */
function childEnv(box: Box, pathDirs: string[], extra: Record<string, string> = {}): Record<string, string> {
	const sys = process.env.SystemRoot ?? "C:\\Windows";
	const env: Record<string, string> = {
		SystemRoot: sys,
		windir: process.env.windir ?? sys,
		ComSpec: process.env.ComSpec ?? path.join(sys, "System32", "cmd.exe"),
		PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
		TEMP: process.env.TEMP ?? os.tmpdir(),
		TMP: process.env.TMP ?? os.tmpdir(),
		PATH: [...pathDirs, path.join(sys, "System32"), path.join(sys, "System32", "WindowsPowerShell", "v1.0")].join(";"),
		LOCALAPPDATA: box.local,
		USERPROFILE: box.profile,
		...extra,
	};
	return env;
}

function run(box: Box, pathDirs: string[], snippet: string, extra: Record<string, string> = {}): string[] {
	const env = childEnv(box, pathDirs, extra);
	const script = `$ErrorActionPreference = 'Stop'; . '${checkSdk.replace(/'/g, "''")}'; ${snippet}`;
	const out = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { env, encoding: "utf8" });
	return out.split(/\r?\n/).filter((line) => line.length > 0);
}

/** The last output line is the JSON the snippet printed. */
function result(lines: string[]): any { return JSON.parse(lines[lines.length - 1]); }

/** Runs a PowerShell snippet (no dot-sourcing) and returns stdout, stderr (warnings) and the exit status. */
function runRaw(box: Box, pathDirs: string[], args: string[], extra: Record<string, string> = {}) {
	const env = childEnv(box, pathDirs, extra);
	const r = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], { env, encoding: "utf8" });
	return { status: r.status, text: `${r.stdout}\n${r.stderr}`, lines: r.stdout.split(/\r?\n/).filter((l) => l.length > 0) };
}

/** Fake %ProgramFiles% with Autodesk\Revit <year> folders; config is the runtimeconfig content, or undefined for no file. */
function fakeProgramFiles(revits: Record<string, string | Buffer | undefined>): string {
	const pf = path.join(sandbox, `pf${++counter}`);
	for (const [year, config] of Object.entries(revits)) {
		const dir = path.join(pf, "Autodesk", `Revit ${year}`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "RevitAPI.dll"), "");
		if (config !== undefined) writeFileSync(path.join(dir, "RevitAPI.runtimeconfig.json"), config);
	}
	return pf;
}
const tfmConfig = (tfm: string) => JSON.stringify({ runtimeOptions: { tfm, framework: { name: "Microsoft.NETCore.App", version: `${tfm.replace("net", "")}.0` } } });

function deployCheck(box: Box, pathDirs: string[], pf: string) {
	return runRaw(box, pathDirs, ["-File", deploy, "-CheckOnly"], { ProgramFiles: pf });
}

const report = "[pscustomobject]@{ ok = $ok; version = (& dotnet --version); root = $env:DOTNET_ROOT; path = $env:PATH } | ConvertTo-Json -Compress";

test("a per-user SDK 10 is used when the system-wide SDK is 9 and Revit 2027 needs 10", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-a"), "9.0.305");
	stubSdk(box.perUser, "10.0.404");
	const lines = run(box, [system], `$ok = Test-PiRevitSdk -TargetFrameworks @('net10.0-windows'); ${report}`);
	const r = result(lines);
	assert.equal(r.ok, true);
	assert.ok(lines.some((l) => l.includes("Using the .NET 10.0.404 SDK") && l.includes("the .NET SDK on PATH is 9.0.305")));
	assert.equal(r.version, "10.0.404");
	assert.equal(r.root, box.perUser);
});

test("an SDK that already works is never replaced", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-b"), "9.0.305");
	stubSdk(box.perUser, "10.0.404");
	const lines = run(box, [system], `$ok = Test-PiRevitSdk -TargetFrameworks @('net8.0-windows'); ${report}`);
	const r = result(lines);
	assert.equal(r.ok, true);
	assert.equal(r.version, "9.0.305");
	assert.equal(r.path.includes(box.perUser), false);
	assert.equal(lines.some((l) => l.includes("Using the")), false);
});

test("without a per-user SDK the check fails with the download link and the zip guidance", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-c"), "9.0.305");
	const lines = run(box, [system], `$ok = Test-PiRevitSdk -TargetFrameworks @('net10.0-windows'); [pscustomobject]@{ ok = $ok } | ConvertTo-Json -Compress`);
	assert.equal(result(lines).ok, false);
	const text = lines.join("\n");
	assert.ok(text.includes("https://dotnet.microsoft.com/en-us/download/dotnet/10.0"));
	assert.ok(text.includes("No administrator rights?"));
	assert.ok(text.includes("SDK 9.0.305"));
});

test("DOTNET_ROOT is preferred over the other per-user folders", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-d"), "9.0.305");
	stubSdk(box.perUser, "10.0.100");
	const custom = stubSdk(path.join(sandbox, "custom-d"), "10.0.404");
	const lines = run(box, [system], `$ok = Test-PiRevitSdk -TargetFrameworks @('net10.0-windows'); ${report}`, { DOTNET_ROOT: custom });
	const r = result(lines);
	assert.equal(r.ok, true);
	assert.ok(lines.some((l) => l.includes("Using the .NET 10.0.404 SDK")));
	assert.equal(r.version, "10.0.404");
	assert.equal(r.root, custom);
});

test("the .dotnet folder in the user profile is found when the LOCALAPPDATA one does not exist", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-e"), "9.0.305");
	stubSdk(box.dotnetDir, "10.0.404");
	const r = result(run(box, [system], "Resolve-PiRevitDotnet -RequiredMajor 10 | ConvertTo-Json -Compress"));
	assert.equal(r.Version, "10.0.404");
	assert.equal(r.Source, box.dotnetDir);
});

test("a per-user SDK is used when there is no dotnet on PATH at all", { skip }, () => {
	const box = newBox();
	stubSdk(box.perUser, "10.0.404");
	const lines = run(box, [], `$ok = Test-PiRevitSdk -TargetFrameworks @('net10.0-windows'); ${report}`);
	const r = result(lines);
	assert.equal(r.ok, true);
	assert.equal(r.version, "10.0.404");
});

test("Use-PiRevitDotnet is idempotent: one PATH entry, one message", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-g"), "9.0.305");
	stubSdk(box.perUser, "10.0.404");
	const lines = run(box, [system], `$null = Use-PiRevitDotnet -RequiredMajor 10; $null = Use-PiRevitDotnet -RequiredMajor 10; [pscustomobject]@{ count = @($env:PATH -split ';' | Where-Object { $_ -eq '${box.perUser.replace(/'/g, "''")}' }).Count } | ConvertTo-Json -Compress`);
	assert.equal(result(lines).count, 1);
	assert.equal(lines.filter((l) => l.includes("Using the")).length, 1);
});

test("a per-user folder whose dotnet prints garbage or fails is ignored", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-h"), "9.0.305");
	stubSdk(box.perUser, "not a version");
	stubSdk(box.dotnetDir, "10.0.404", { versionExit: 1 });
	const lines = run(box, [system], `$ok = Test-PiRevitSdk -TargetFrameworks @('net10.0-windows'); [pscustomobject]@{ ok = $ok; resolved = ($null -eq (Resolve-PiRevitDotnet -RequiredMajor 10)) } | ConvertTo-Json -Compress`);
	const r = result(lines);
	assert.equal(r.ok, false);
	assert.equal(r.resolved, true);
});

test("a per-user SDK in a folder name with brackets and a space is found", { skip }, () => {
	const box = newBox();
	const profile = path.join(sandbox, "bracket-box", "Jo [x] User");
	mkdirSync(profile, { recursive: true });
	const odd: Box = { ...box, profile, dotnetDir: path.join(profile, ".dotnet") };
	const system = stubSdk(path.join(sandbox, "sys-i"), "9.0.305");
	stubSdk(odd.dotnetDir, "10.0.404");
	const r = result(run(odd, [system], "Resolve-PiRevitDotnet -RequiredMajor 10 | ConvertTo-Json -Compress"));
	assert.equal(r.Version, "10.0.404");
	assert.equal(r.Source, odd.dotnetDir);
});

test("a per-user SDK that warns on stderr but exits 0 is accepted under ErrorActionPreference Stop", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-j"), "9.0.305");
	stubSdk(box.perUser, "10.0.404", { stderr: "some warning" });
	const lines = run(box, [system], `$ErrorActionPreference = 'Stop'; $ok = Test-PiRevitSdk -TargetFrameworks @('net10.0-windows'); ${report}`);
	const r = result(lines);
	assert.equal(r.ok, true);
	assert.equal(r.version, "10.0.404");
});

test("the notice says why the per-user SDK is used", { skip }, () => {
	const withPath = newBox();
	stubSdk(withPath.perUser, "10.0.404");
	const system = stubSdk(path.join(sandbox, "sys-k"), "9.0.305");
	const first = run(withPath, [system], "$null = Use-PiRevitDotnet -RequiredMajor 10; '{}'");
	assert.ok(first.some((l) => l.includes("the .NET SDK on PATH is 9.0.305")));

	const noPath = newBox();
	stubSdk(noPath.perUser, "10.0.404");
	const second = run(noPath, [], "$null = Use-PiRevitDotnet -RequiredMajor 10; '{}'");
	assert.ok(second.some((l) => l.includes("no usable .NET SDK on PATH")));
});

test("first-run defaults are set when unset and a value the user set is kept", { skip }, () => {
	const snippet = "Set-PiRevitDotnetDefaults; [pscustomobject]@{ nologo = $env:DOTNET_NOLOGO; cert = $env:DOTNET_GENERATE_ASPNET_CERTIFICATE; tools = $env:DOTNET_ADD_GLOBAL_TOOLS_TO_PATH; multilevel = $env:DOTNET_MULTILEVEL_LOOKUP } | ConvertTo-Json -Compress";
	const unset = result(run(newBox(), [], snippet));
	assert.equal(unset.nologo, "1");
	assert.equal(unset.cert, "false");
	assert.equal(unset.tools, "false");
	assert.equal(unset.multilevel, null);
	const kept = result(run(newBox(), [], snippet, { DOTNET_NOLOGO: "0", DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "true" }));
	assert.equal(kept.nologo, "0");
	assert.equal(kept.cert, "false");
	assert.equal(kept.tools, "true");
});

// ---------------------------------------------------------------------------------------------
// SDK selection, target framework detection and the build/deploy scripts.
// ---------------------------------------------------------------------------------------------

const envNames = ["PATH", "DOTNET_ROOT", "DOTNET_NOLOGO", "DOTNET_GENERATE_ASPNET_CERTIFICATE", "DOTNET_ADD_GLOBAL_TOOLS_TO_PATH"];
/** PowerShell that prints the five environment variables a script might change, as JSON, under the given key. */
const envSnapshot = (key: string) => `$${key} = [ordered]@{}; foreach ($n in @(${envNames.map((n) => `'${n}'`).join(",")})) { $${key}[$n] = [Environment]::GetEnvironmentVariable($n, 'Process') }`;

test("a per-user SDK that is too old is rejected", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-old1"), "9.0.305");
	stubSdk(box.perUser, "9.0.100");
	stubSdk(box.dotnetDir, "8.0.404");
	assert.equal(result(run(box, [system], "[pscustomobject]@{ r = ($null -eq (Resolve-PiRevitDotnet -RequiredMajor 10)) } | ConvertTo-Json -Compress")).r, true);
	// Without any dotnet on PATH the too-old per-user SDKs are rejected too.
	assert.equal(result(run(box, [], "[pscustomobject]@{ r = ($null -eq (Resolve-PiRevitDotnet -RequiredMajor 10)) } | ConvertTo-Json -Compress")).r, true);
	// ... while the same folders satisfy a lower requirement.
	assert.equal(result(run(box, [], "(Resolve-PiRevitDotnet -RequiredMajor 8) | ConvertTo-Json -Compress")).Major >= 8, true);
});

const freeDrive = "QRSTUVWXYZ".split("").find((letter) => !existsSync(`${letter}:/`));

test("candidate folders that throw or contain a semicolon are skipped without hiding a good SDK", { skip: skip || !freeDrive }, () => {
	const system = stubSdk(path.join(sandbox, "sys-bad"), "9.0.305");
	const free = freeDrive as string;
	const snippet = "$r = Resolve-PiRevitDotnet -RequiredMajor 10; [pscustomobject]@{ version = $r.Version; source = $r.Source } | ConvertTo-Json -Compress";

	// DOTNET_ROOT with characters a path cannot hold, then the good LOCALAPPDATA folder.
	const a = newBox();
	stubSdk(a.perUser, "10.0.404");
	assert.equal(result(run(a, [system], snippet, { DOTNET_ROOT: "bad|folder<name>" })).source, a.perUser);

	// DOTNET_ROOT is a real folder holding an SDK, but its path contains ';': never used.
	const b = newBox();
	const semicolon = stubSdk(path.join(sandbox, "semi;colon"), "10.0.500");
	stubSdk(b.perUser, "10.0.404");
	const rb = result(run(b, [system], snippet, { DOTNET_ROOT: semicolon }));
	assert.equal(rb.source, b.perUser);
	assert.equal(rb.version, "10.0.404");

	// LOCALAPPDATA on a drive that does not exist (Join-Path throws), good SDK in the profile folder.
	const c = newBox();
	stubSdk(c.dotnetDir, "10.0.404");
	assert.equal(result(run(c, [system], snippet, { LOCALAPPDATA: `${free}:/nowhere` })).source, c.dotnetDir);

	// USERPROFILE on a missing drive and a good LOCALAPPDATA folder.
	const d = newBox();
	stubSdk(d.perUser, "10.0.404");
	assert.equal(result(run(d, [system], snippet, { USERPROFILE: `${free}:/nowhere` })).source, d.perUser);

	// Nothing good anywhere: null, no exception.
	const e = newBox();
	assert.equal(result(run(e, [system], "[pscustomobject]@{ r = ($null -eq (Resolve-PiRevitDotnet -RequiredMajor 10)) } | ConvertTo-Json -Compress", { DOTNET_ROOT: "bad|x", LOCALAPPDATA: `${free}:/nowhere`, USERPROFILE: `${free}:/nowhere` })).r, true);
});

test("a per-user lookup only accepts dotnet.exe", { skip }, () => {
	const box = newBox();
	mkdirSync(box.perUser, { recursive: true });
	writeFileSync(path.join(box.perUser, "dotnet.cmd"), "@echo off\r\necho 10.0.404\r\n");
	writeFileSync(path.join(box.perUser, "dotnet.bat"), "@echo off\r\necho 10.0.404\r\n");
	assert.equal(result(run(box, [], "[pscustomobject]@{ r = ($null -eq (Resolve-PiRevitDotnet -RequiredMajor 10)) } | ConvertTo-Json -Compress")).r, true);
});

test("Resolve-PiRevitDotnet changes nothing in the environment", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-pure"), "9.0.305");
	stubSdk(box.perUser, "10.0.404");
	const r = result(run(box, [system], `${envSnapshot("before")}; $null = Resolve-PiRevitDotnet -RequiredMajor 10; ${envSnapshot("after")}; [pscustomobject]@{ same = (($before | ConvertTo-Json -Compress) -eq ($after | ConvertTo-Json -Compress)) } | ConvertTo-Json -Compress`));
	assert.equal(r.same, true);
});

// --- deploy.ps1 -CheckOnly end to end with a fake %ProgramFiles% ---------------------------------

test("deploy -CheckOnly takes the framework from RevitAPI.runtimeconfig.json, not from the year", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-fw"), "10.0.404");
	const broken = "{ this is not json";
	const cases: Array<[Record<string, string | Buffer | undefined>, string, boolean]> = [
		[{ "2025": tfmConfig("net10.0"), "2027": tfmConfig("net10.0") }, "Detected Revit: 2025 (.NET 10), 2027 (.NET 10)", false],
		[{ "2025": tfmConfig("net8.0"), "2027": tfmConfig("net10.0") }, "Detected Revit: 2025 (.NET 8), 2027 (.NET 10)", false],
		// A tfm with a -windows suffix is read like the plain one.
		[{ "2025": tfmConfig("net10.0-windows"), "2027": tfmConfig("net10.0-windows10.0.19041") }, "Detected Revit: 2025 (.NET 10), 2027 (.NET 10)", false],
		// No file: the year decides, silently.
		[{ "2025": undefined, "2027": undefined }, "Detected Revit: 2025 (.NET 8), 2027 (.NET 10)", false],
		// A file that cannot be understood: the year decides, and the line and a warning say so.
		[{ "2025": broken, "2027": "" }, "Detected Revit: 2025 (.NET 8, assumed from the year), 2027 (.NET 10, assumed from the year)", true],
		[{ "2025": JSON.stringify({ runtimeOptions: {} }), "2027": JSON.stringify({ other: 1 }) }, "Detected Revit: 2025 (.NET 8, assumed from the year), 2027 (.NET 10, assumed from the year)", true],
		[{ "2025": '{ /* comment */ "runtimeOptions": { "tfm": "net10.0", } }', "2027": Buffer.from(tfmConfig("net10.0"), "utf16le") }, "Detected Revit: 2025 (.NET 8, assumed from the year), 2027 (.NET 10, assumed from the year)", true],
	];
	for (const [revits, expected, assumed] of cases) {
		const r = deployCheck(box, [system], fakeProgramFiles(revits));
		assert.equal(r.status, 0, r.text);
		assert.ok(r.lines.includes(expected), `${expected}
${r.text}`);
		assert.equal(r.text.includes("could not be read from"), assumed, r.text);
		assert.equal(r.text.includes("assumed from the year"), assumed, r.text);
	}
});

test("deploy -CheckOnly skips a Revit with an unsupported .NET major and never guesses a framework", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-fw12"), "10.0.404");
	const r = deployCheck(box, [system], fakeProgramFiles({ "2025": tfmConfig("net10.0"), "2028": tfmConfig("net12.0") }));
	assert.equal(r.status, 0, r.text);
	assert.ok(r.lines.includes("Detected Revit: 2025 (.NET 10), 2028 (.NET 12, not supported)"), r.text);
	assert.ok(r.text.includes("Skipping Revit 2028: it reports .NET 12, which this add-in version does not target."), r.text);
	assert.equal(r.text.includes("Skipping Revit 2025"), false, r.text);

	// Nothing left to build: a clear message and exit 1.
	const none = deployCheck(box, [system], fakeProgramFiles({ "2028": tfmConfig("net12.0") }));
	assert.equal(none.status, 1, none.text);
	assert.ok(none.text.includes("No installed Revit uses a .NET version this add-in version targets"), none.text);

	// Explicitly requested: an error.
	const pf = fakeProgramFiles({ "2025": tfmConfig("net10.0"), "2028": tfmConfig("net12.0") });
	const explicit = runRaw(box, [system], ["-File", deploy, "-CheckOnly", "-RevitVersion", "2028"], { ProgramFiles: pf });
	assert.equal(explicit.status, 1, explicit.text);
	assert.ok(explicit.text.includes("Revit 2028 reports .NET 12, which this add-in version does not target"), explicit.text);
});

test("deploy -CheckOnly: PATH SDK 9 and per-user SDK 10 keep Revit 2025 (net8) and 2027 (net10)", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-d9"), "9.0.305");
	stubSdk(box.perUser, "10.0.404");
	const r = deployCheck(box, [system], fakeProgramFiles({ "2025": tfmConfig("net8.0"), "2027": tfmConfig("net10.0") }));
	assert.equal(r.status, 0, r.text);
	assert.ok(r.lines.includes("Detected Revit: 2025 (.NET 8), 2027 (.NET 10)"), r.text);
	const notices = r.lines.filter((l) => l.startsWith("Using the .NET"));
	assert.equal(notices.length, 1, r.text);
	assert.ok(notices[0].includes("10.0.404") && notices[0].includes(box.perUser) && notices[0].includes("the .NET SDK on PATH is 9.0.305"), notices[0]);
	assert.equal(r.text.includes("Skipping Revit"), false);
});

test("deploy -CheckOnly: only a per-user SDK 8 keeps Revit 2025 and skips 2027 with a warning", { skip }, () => {
	for (const pathSdk of [null, "6.0.428"]) {
		const box = newBox();
		const dirs = pathSdk ? [stubSdk(path.join(sandbox, `sys-d6-${counter}`), pathSdk)] : [];
		stubSdk(box.perUser, "8.0.404");
		const r = deployCheck(box, dirs, fakeProgramFiles({ "2025": tfmConfig("net8.0"), "2027": tfmConfig("net10.0") }));
		assert.equal(r.status, 0, r.text);
		assert.ok(r.text.includes("Skipping Revit 2027"), r.text);
		assert.equal(r.text.includes("Skipping Revit 2025"), false, r.text);
		const notices = r.lines.filter((l) => l.startsWith("Using the .NET 8.0.404 SDK"));
		assert.equal(notices.length, 1, r.text);
		assert.ok(notices[0].includes(pathSdk ? `the .NET SDK on PATH is ${pathSdk}` : "no usable .NET SDK on PATH"), notices[0]);
	}
});

test("deploy -CheckOnly: nothing usable prints the help text and exits 1", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-none"), "9.0.305");
	const r = deployCheck(box, [system], fakeProgramFiles({ "2025": tfmConfig("net10.0"), "2027": tfmConfig("net10.0") }));
	assert.equal(r.status, 1, r.text);
	assert.ok(r.text.includes("pi-revit prerequisite check: Detected Revit: 2025 (.NET 10), 2027 (.NET 10)"), r.text);
	assert.ok(r.text.includes("https://dotnet.microsoft.com/en-us/download/dotnet/10.0"));
	assert.ok(r.text.includes("dotnet.exe must be directly in that folder"));
	assert.ok(r.text.includes("No administrator rights?"));

	// An explicitly requested -RevitVersion without a usable SDK also fails, even though 2025 would work.
	const old = newBox();
	const sys8 = stubSdk(path.join(sandbox, "sys-none8"), "8.0.404");
	const pf = fakeProgramFiles({ "2025": tfmConfig("net8.0"), "2027": tfmConfig("net10.0") });
	const explicit = runRaw(old, [sys8], ["-File", deploy, "-CheckOnly", "-RevitVersion", "2027"], { ProgramFiles: pf });
	assert.equal(explicit.status, 1, explicit.text);
	assert.ok(explicit.text.includes("https://dotnet.microsoft.com/en-us/download/dotnet/10.0"));
});

test("a session that calls deploy.ps1 -CheckOnly keeps its environment", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-env"), "9.0.305");
	stubSdk(box.perUser, "10.0.404");
	const pf = fakeProgramFiles({ "2025": tfmConfig("net10.0"), "2027": tfmConfig("net10.0") });
	const script = `$ErrorActionPreference = 'Stop'; ${envSnapshot("before")}; & '${q(deploy)}' -CheckOnly | Out-Null; $code = $LASTEXITCODE; ${envSnapshot("after")}; [pscustomobject]@{ code = $code; before = $before; after = $after } | ConvertTo-Json -Compress -Depth 4`;
	const r = runRaw(box, [system], ["-Command", script], { ProgramFiles: pf });
	const out = JSON.parse(r.lines[r.lines.length - 1]);
	assert.equal(out.code, 0, r.text);
	assert.deepEqual(out.after, out.before);
	assert.equal(out.after.DOTNET_ROOT, null);
	assert.equal(out.after.DOTNET_NOLOGO, null);
});

// --- build.ps1 with stub dotnets ------------------------------------------------------------------

/** Runs build.ps1 for each requested framework in ONE session and reports the environment before/after each call. */
function buildSession(box: Box, pathDirs: string[], frameworks: string[], extra: Record<string, string> = {}) {
	const calls = frameworks.map((fw) => `${envSnapshot("b")}; $err = $null; $code = $null; try { & '${q(buildScript)}' -TargetFramework ${fw} -RevitApiPath 'C:/fake revit' | Out-Null; $code = $LASTEXITCODE } catch { $err = $_.Exception.Message }; ${envSnapshot("a")}; $all += [pscustomobject]@{ fw = '${fw}'; code = $code; err = $err; same = (($b | ConvertTo-Json -Compress) -eq ($a | ConvertTo-Json -Compress)) }`).join("; ");
	const script = `$ErrorActionPreference = 'Stop'; $all = @(); ${calls}; ConvertTo-Json -Compress -InputObject @($all)`;
	const r = runRaw(box, pathDirs, ["-Command", script], extra);
	return { raw: r, out: JSON.parse(r.lines[r.lines.length - 1]) as Array<{ fw: string; code: number | null; err: string | null; same: boolean }> };
}

test("build.ps1 builds each framework with the SDK that fits it and leaves the session environment alone", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-b9"), "9.0.305");
	stubSdk(box.perUser, "10.0.404");
	const { raw, out } = buildSession(box, [system], ["net8.0-windows", "net10.0-windows"]);
	assert.equal(out.length, 2, raw.text);
	assert.ok(out.every((o) => o.same && o.err === null), raw.text);

	const pathLog = stubLog(system);
	const userLog = stubLog(box.perUser);
	assert.equal(pathLog.length, 1, pathLog.join("\n"));
	assert.equal(userLog.length, 1, userLog.join("\n"));
	assert.ok(pathLog[0].startsWith(path.join(system, "dotnet.exe")) && pathLog[0].includes("-p:TargetFrameworks=net8.0-windows"), pathLog[0]);
	assert.ok(userLog[0].startsWith(path.join(box.perUser, "dotnet.exe")) && userLog[0].includes("-p:TargetFrameworks=net10.0-windows"), userLog[0]);
	assert.ok(userLog[0].includes("-p:RevitApiPath=C:/fake revit"), userLog[0]);
});

test("build.ps1 leaves the environment alone when the build fails, and when no SDK fits", { skip }, () => {
	const failing = newBox();
	const system = stubSdk(path.join(sandbox, "sys-bf"), "9.0.305");
	stubSdk(failing.perUser, "10.0.404", { exitCode: 3 });
	const failed = buildSession(failing, [system], ["net10.0-windows"]);
	assert.equal(failed.out[0].same, true, failed.raw.text);
	assert.ok(failed.out[0].err && failed.out[0].err.includes("exit code 3"), failed.raw.text);
	assert.equal(stubLog(failing.perUser).length, 1);

	const none = newBox();
	const noFit = buildSession(none, [system], ["net10.0-windows"]);
	assert.equal(noFit.out[0].same, true, noFit.raw.text);
	assert.equal(noFit.out[0].code, 1, noFit.raw.text);
	assert.ok(noFit.raw.text.includes("pi-revit prerequisite check"), noFit.raw.text);
	assert.equal(stubLog(system).length, 0);
});

test("build.ps1 restores the first-run defaults to 'not set' and keeps values the user set", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-bd"), "9.0.305");
	const set = buildSession(box, [system], ["net8.0-windows"], { DOTNET_NOLOGO: "0", DOTNET_ROOT: "C:/somewhere" });
	assert.equal(set.out[0].same, true, set.raw.text);
	const unset = buildSession(newBox(), [system], ["net8.0-windows"]);
	assert.equal(unset.out[0].same, true, unset.raw.text);
});

test("a finally block runs when a script ends with exit inside try (the construct build.ps1 relies on)", { skip }, () => {
	const box = newBox();
	const file = path.join(sandbox, "exit-finally.ps1");
	writeFileSync(file, "try { $env:PI_REVIT_TEST_VAR = '1'; exit 1 } finally { $env:PI_REVIT_TEST_VAR = $null }\r\n");
	const r = runRaw(box, [], ["-Command", `& '${q(file)}'; [pscustomobject]@{ code = $LASTEXITCODE; value = $env:PI_REVIT_TEST_VAR } | ConvertTo-Json -Compress`]);
	const out = JSON.parse(r.lines[r.lines.length - 1]);
	assert.equal(out.code, 1);
	assert.equal(out.value, null);
});

// ---------------------------------------------------------------------------------------------
// The first-run defaults during the version probe.
// ---------------------------------------------------------------------------------------------

test("the version probe runs with the first-run defaults and puts the variables back", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-probe"), "10.0.404");
	const snippet = "$null = Resolve-PiRevitDotnet -RequiredMajor 8; [pscustomobject]@{ nologo = $env:DOTNET_NOLOGO; cert = $env:DOTNET_GENERATE_ASPNET_CERTIFICATE; tools = $env:DOTNET_ADD_GLOBAL_TOOLS_TO_PATH } | ConvertTo-Json -Compress";
	const after = result(run(box, [system], snippet));
	assert.deepEqual(after, { nologo: null, cert: null, tools: null });
	assert.ok(stubLog(path.join(system, "versionlog.txt").replace("versionlog.txt", "")).length === 0);
	const seen = readFileSync(path.join(system, "versionlog.txt"), "utf8");
	assert.ok(seen.includes("NOLOGO=1 CERT=false TOOLS=false"), seen);

	// A value the user set is passed through, and is still the user's value afterwards.
	const kept = newBox();
	const system2 = stubSdk(path.join(sandbox, "sys-probe2"), "10.0.404");
	const afterKept = result(run(kept, [system2], snippet, { DOTNET_NOLOGO: "0" }));
	assert.equal(afterKept.nologo, "0");
	assert.ok(readFileSync(path.join(system2, "versionlog.txt"), "utf8").includes("NOLOGO=0 CERT=false TOOLS=false"));
});

// ---------------------------------------------------------------------------------------------
// deploy.ps1 and build.ps1 end to end in a sandbox: copies of the scripts, a fake %ProgramFiles%
// and %APPDATA%, and stub dotnet.exe files that "build" by writing the files a real build writes.
// Nothing here touches the real %APPDATA% or the worktree's bin folder.
// ---------------------------------------------------------------------------------------------

interface Sb { dir: string; pf: string; appdata: string; box: Box; system: string | null; deployPath: string; revitFolder: (year: string) => string; outDir: (tfm: string) => string; }

function newSandbox(revits: Record<string, string | Buffer | undefined>, options: { pathSdk?: string | null; perUser?: string } = {}): Sb {
	const dir = path.join(sandbox, `sb${++counter}`);
	mkdirSync(path.join(dir, "scripts"), { recursive: true });
	for (const name of readdirSync(scriptsDir)) {
		if (name.endsWith(".ps1")) copyFileSync(path.join(scriptsDir, name), path.join(dir, "scripts", name));
	}
	mkdirSync(path.join(dir, "src", "Revit"), { recursive: true });
	writeFileSync(path.join(dir, "src", "Revit", "RevitBridge.addin"), "<RevitAddIns />");
	writeFileSync(path.join(dir, "src", "Revit", "RevitBridge.csproj"), "<Project />");
	writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "9.9.9" }));
	const appdata = path.join(dir, "appdata");
	mkdirSync(appdata, { recursive: true });
	const pf = fakeProgramFiles(revits);
	const box = newBox();
	const pathSdk = options.pathSdk === undefined ? "10.0.404" : options.pathSdk;
	const system = pathSdk ? stubSdk(path.join(dir, "system-dotnet"), pathSdk, { writeOutput: true }) : null;
	if (options.perUser) stubSdk(box.perUser, options.perUser, { writeOutput: true });
	return {
		dir, pf, appdata, box, system,
		deployPath: path.join(dir, "scripts", "deploy.ps1"),
		revitFolder: (year) => path.join(pf, "Autodesk", `Revit ${year}`),
		outDir: (tfm) => path.join(dir, "src", "Revit", "bin", "Release", tfm),
	};
}

/**
 * Runs `& deploy.ps1 <args>` in a PowerShell session where Get-Process is shadowed by an empty
 * function, so a Revit that happens to run on this machine does not stop the script.
 */
function runSandbox(sb: Sb, args: string, extra: Record<string, string> = {}) {
	const script = `function Get-Process { }; & '${q(sb.deployPath)}' ${args}; exit $LASTEXITCODE`;
	const r = runRaw(sb.box, sb.system ? [sb.system] : [], ["-Command", script], { ProgramFiles: sb.pf, APPDATA: sb.appdata, ...extra });
	// The host wraps long lines when its output is redirected; whitespace is flattened so messages can be matched.
	return { ...r, text: r.text.replace(/\s+/g, " ") };
}

const addinFolder = (sb: Sb, year: string) => path.join(sb.appdata, "Autodesk", "Revit", "Addins", year, "RevitBridge");
const addinDll = (sb: Sb, year: string) => path.join(addinFolder(sb, year), "RevitBridge.dll");
const deployedDll = (sb: Sb, year: string) => (existsSync(addinDll(sb, year)) ? readFileSync(addinDll(sb, year), "utf8") : null);

test("deploy.ps1: two Revits on the same framework each get the add-in built against their own Revit", { skip }, () => {
	const sb = newSandbox({ "2025": tfmConfig("net10.0"), "2026": tfmConfig("net10.0") });
	const r = runSandbox(sb, "");
	assert.equal(r.status, 0, r.text);
	assert.equal(deployedDll(sb, "2025"), `built-for=${sb.revitFolder("2025")}`, r.text);
	assert.equal(deployedDll(sb, "2026"), `built-for=${sb.revitFolder("2026")}`, r.text);
	assert.equal(stubLog(sb.system as string).length, 2);
	// The record file stays next to the output folder and is not copied into the add-in folder.
	assert.equal(existsSync(path.join(addinFolder(sb, "2025"), "net10.0-windows.revit-api.txt")), false);
	assert.equal(readFileSync(path.join(sb.dir, "src", "Revit", "bin", "Release", "net10.0-windows.revit-api.txt"), "utf8"), sb.revitFolder("2026"));
});

test("deploy.ps1: a failed build for one Revit does not stop the next one and is reported", { skip }, () => {
	const sb = newSandbox({ "2025": tfmConfig("net10.0"), "2026": tfmConfig("net10.0") });
	writeFileSync(path.join(sb.revitFolder("2025"), "FAIL_BUILD"), "1");
	const r = runSandbox(sb, "");
	assert.equal(r.status, 1, r.text);
	assert.equal(deployedDll(sb, "2025"), null, r.text);
	assert.equal(existsSync(addinFolder(sb, "2025")), false);
	assert.equal(deployedDll(sb, "2026"), `built-for=${sb.revitFolder("2026")}`, r.text);
	assert.ok(r.text.includes("nothing was deployed for it"), r.text);
	assert.ok(r.text.includes("Deployed: Revit 2026"), r.text);
	assert.ok(r.text.includes("Not deployed: Revit 2025 (build failed)"), r.text);
});

test("deploy.ps1: with only the older SDK only the Revit it can build is built and deployed", { skip }, () => {
	const sb = newSandbox({ "2025": tfmConfig("net8.0"), "2027": tfmConfig("net10.0") }, { pathSdk: "8.0.404" });
	const r = runSandbox(sb, "");
	assert.equal(r.status, 0, r.text);
	assert.ok(r.text.includes("Skipping Revit 2027"), r.text);
	assert.equal(deployedDll(sb, "2025"), `built-for=${sb.revitFolder("2025")}`, r.text);
	assert.equal(deployedDll(sb, "2027"), null);
	const log = stubLog(sb.system as string);
	assert.equal(log.length, 1, log.join("\n"));
	assert.ok(log[0].includes("net8.0-windows"));
});

test("deploy.ps1 -SkipBuild refuses output compiled against another Revit and deploys the matching one", { skip }, () => {
	const sb = newSandbox({ "2025": tfmConfig("net10.0"), "2026": tfmConfig("net10.0") });
	const out = sb.outDir("net10.0-windows");
	mkdirSync(out, { recursive: true });
	writeFileSync(path.join(out, "RevitBridge.dll"), "prebuilt");
	// Recorded as Revit 2026's folder, written in another case and with a trailing separator.
	writeFileSync(path.join(path.dirname(out), "net10.0-windows.revit-api.txt"), sb.revitFolder("2026").toUpperCase() + path.sep);
	const r = runSandbox(sb, "-SkipBuild");
	assert.equal(r.status, 1, r.text);
	assert.equal(deployedDll(sb, "2026"), "prebuilt", r.text);
	assert.equal(existsSync(addinFolder(sb, "2025")), false);
	assert.ok(r.text.includes("was compiled against"), r.text);
	assert.ok(r.text.includes("nothing was deployed for Revit 2025"), r.text);
	assert.ok(r.text.includes("without -SkipBuild"), r.text);
	assert.ok(r.text.includes("Not deployed: Revit 2025 (build output is for another Revit)"), r.text);
	assert.ok(r.text.includes("Deployed: Revit 2026"), r.text);
	assert.equal(stubLog(sb.system as string).length, 0, "-SkipBuild must not build");
});

test("deploy.ps1 -SkipBuild refuses build output that has no record of its Revit", { skip }, () => {
	const sb = newSandbox({ "2025": tfmConfig("net10.0"), "2026": tfmConfig("net10.0") });
	const out = sb.outDir("net10.0-windows");
	mkdirSync(out, { recursive: true });
	writeFileSync(path.join(out, "RevitBridge.dll"), "prebuilt");
	const r = runSandbox(sb, "-SkipBuild");
	assert.equal(r.status, 1, r.text);
	assert.equal(existsSync(addinFolder(sb, "2025")), false);
	assert.equal(existsSync(addinFolder(sb, "2026")), false);
	assert.ok(r.text.includes("has no record of which Revit it was compiled against"), r.text);
	assert.ok(r.text.includes("Deployed: none"), r.text);
});

test("deploy.ps1 builds with the first-run defaults and keeps values the user set", { skip }, () => {
	const sb = newSandbox({ "2025": tfmConfig("net10.0") });
	const r = runSandbox(sb, "");
	assert.equal(r.status, 0, r.text);
	const line = stubLog(sb.system as string)[0];
	assert.ok(line.includes("NOLOGO=1 CERT=false TOOLS=false"), line);

	const kept = newSandbox({ "2025": tfmConfig("net10.0") });
	const r2 = runSandbox(kept, "", { DOTNET_NOLOGO: "0", DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "true" });
	assert.equal(r2.status, 0, r2.text);
	const line2 = stubLog(kept.system as string)[0];
	assert.ok(line2.includes("NOLOGO=0 CERT=false TOOLS=true"), line2);
});

test("deploy.ps1 never builds a Revit with an unsupported .NET version and can be told to fail on it", { skip }, () => {
	const sb = newSandbox({ "2025": tfmConfig("net10.0"), "2028": tfmConfig("net12.0") });
	const r = runSandbox(sb, "");
	assert.equal(r.status, 0, r.text);
	assert.ok(r.text.includes("Skipping Revit 2028: it reports .NET 12, which this add-in version does not target."), r.text);
	assert.equal(deployedDll(sb, "2025"), `built-for=${sb.revitFolder("2025")}`);
	assert.equal(existsSync(addinFolder(sb, "2028")), false);
	assert.equal(stubLog(sb.system as string).length, 1);

	const explicit = newSandbox({ "2028": tfmConfig("net12.0") });
	const r2 = runSandbox(explicit, "-RevitVersion 2028");
	assert.equal(r2.status, 1, r2.text);
	assert.ok(r2.text.includes("reports .NET 12"), r2.text);
	assert.equal(stubLog(explicit.system as string).length, 0);
	assert.equal(existsSync(addinFolder(explicit, "2028")), false);
});

test("deploy.ps1 prints the per-user SDK notice once, not once per build", { skip }, () => {
	const sb = newSandbox({ "2025": tfmConfig("net10.0"), "2027": tfmConfig("net10.0") }, { pathSdk: "9.0.305", perUser: "10.0.404" });
	const r = runSandbox(sb, "");
	assert.equal(r.status, 0, r.text);
	assert.equal(r.lines.filter((l) => l.startsWith("Using the .NET")).length, 1, r.text);
	assert.equal(stubLog(sb.box.perUser).length, 2);
	assert.equal(stubLog(sb.system as string).length, 0);
	assert.equal(deployedDll(sb, "2025"), `built-for=${sb.revitFolder("2025")}`);
	assert.equal(deployedDll(sb, "2027"), `built-for=${sb.revitFolder("2027")}`);
});

test("deploy.ps1 accepts a Revit folder with square brackets in its name", { skip }, () => {
	const box = newBox();
	const system = stubSdk(path.join(sandbox, "sys-brackets"), "10.0.404");
	const folder = path.join(sandbox, "api [x] folder");
	mkdirSync(folder, { recursive: true });
	writeFileSync(path.join(folder, "RevitAPI.dll"), "");
	writeFileSync(path.join(folder, "RevitAPI.runtimeconfig.json"), tfmConfig("net10.0"));
	const r = runRaw(box, [system], ["-File", deploy, "-CheckOnly", "-RevitVersion", "2025", "-RevitApiPath", folder], {});
	assert.equal(r.status, 0, r.text);
});

test("deploy.ps1 -SkipBuild accepts a record (UTF-8 without BOM) naming a Revit folder with a non-ASCII character", { skip }, () => {
	const sb = newSandbox({});
	const folder = path.join(sb.dir, "Revit caf\u00e9 2025");
	mkdirSync(folder, { recursive: true });
	writeFileSync(path.join(folder, "RevitAPI.dll"), "");
	writeFileSync(path.join(folder, "RevitAPI.runtimeconfig.json"), tfmConfig("net10.0"));
	const out = sb.outDir("net10.0-windows");
	mkdirSync(out, { recursive: true });
	writeFileSync(path.join(out, "RevitBridge.dll"), "prebuilt");
	writeFileSync(path.join(path.dirname(out), "net10.0-windows.revit-api.txt"), Buffer.from(folder, "utf8"));
	const r = runSandbox(sb, `-SkipBuild -RevitVersion 2025 -RevitApiPath '${q(folder)}'`);
	assert.equal(r.status, 0, r.text);
	assert.equal(deployedDll(sb, "2025"), "prebuilt", r.text);
});
