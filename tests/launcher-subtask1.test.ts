import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { createPiTempRoot, sharedRuntimePath } from "./tmp-paths.ts";
import {
	DEFAULT_PRESET_BOOTSTRAP_CONTENT,
	FENCE_BASE_BOOTSTRAP_CONTENT,
	ensureBootstrapConfigs,
} from "../launcher/bootstrap-configs.ts";
import { parseLauncherArguments } from "../launcher/cli-options.ts";
import { validateFenceConfig } from "../launcher/config-guard.ts";
import { runPiFenced } from "../launcher/pi-fenced.ts";
import {
	DEFAULT_PRESET_FILE_NAME,
	PI_AGENT_DIR_ENV,
	SELECTION_FILE_NAME,
	resolveAgentDir,
	resolveFencePaths,
} from "../launcher/path-resolution.ts";
import { buildLaunchSpec } from "../launcher/run-under-fence.ts";
import { writeLockedSettingsFile } from "../launcher/self-protection.ts";
import { writeRecordingFence } from "./fence-executable-fixture.ts";

const TEST_LOCKED_SETTINGS_PATH = sharedRuntimePath(
	"runtime",
	"launcher-locked-settings.json",
);

test("parseLauncherArguments keeps unknown args as pi args", () => {
	const parsed = parseLauncherArguments(["--model", "provider/model", "hello"]);
	assert.equal(parsed.withoutFence, false);
	assert.equal(parsed.fenceMonitor, false);
	assert.equal(parsed.allowSelfModify, false);
	assert.deepEqual(parsed.piArgs, ["--model", "provider/model", "hello"]);
	assert.deepEqual(parsed.warnings, []);
});

test("parseLauncherArguments handles launcher flags and separator", () => {
	const parsed = parseLauncherArguments([
		"--fence-monitor",
		"--allow-self-modify",
		"--",
		"--model",
		"x/y",
	]);
	assert.equal(parsed.withoutFence, false);
	assert.equal(parsed.fenceMonitor, true);
	assert.equal(parsed.allowSelfModify, true);
	assert.deepEqual(parsed.piArgs, ["--model", "x/y"]);
	assert.deepEqual(parsed.warnings, []);
});

test("parseLauncherArguments treats --help before -- as launcher help", () => {
	const parsed = parseLauncherArguments(["--fence-monitor", "--help", "--model", "x/y"]);
	assert.equal(parsed.helpRequested, true);
	assert.equal(parsed.fenceMonitor, true);
	assert.deepEqual(parsed.piArgs, []);
});

test("parseLauncherArguments keeps --help after -- as a pi arg", () => {
	const parsed = parseLauncherArguments(["--", "--help"]);
	assert.equal(parsed.helpRequested, false);
	assert.deepEqual(parsed.piArgs, ["--help"]);
});

test("parseLauncherArguments ignores monitor in without-fence mode with warning", () => {
	const parsed = parseLauncherArguments(["--without-fence", "--fence-monitor"]);
	assert.equal(parsed.withoutFence, true);
	assert.equal(parsed.fenceMonitor, false);
	assert.equal(parsed.allowSelfModify, false);
	assert.deepEqual(parsed.warnings, ["--fence-monitor ignored in --without-fence mode"]);
});

test("parseLauncherArguments recognizes persistent macOS pasteboard flags", () => {
	const parsed = parseLauncherArguments([
		"--allow-macos-pasteboard-permanently",
		"--",
		"--model",
		"x/y",
	]);
	assert.equal(parsed.allowMacosPasteboardPermanently, true);
	assert.equal(parsed.disallowMacosPasteboardPermanently, false);
	assert.deepEqual(parsed.piArgs, ["--model", "x/y"]);
});

test("parseLauncherArguments rejects conflicting persistent macOS pasteboard flags", () => {
	assert.throws(
		() =>
			parseLauncherArguments([
				"--allow-macos-pasteboard-permanently",
				"--disallow-macos-pasteboard-permanently",
			]),
		/cannot be used together/,
	);
});

test("parseLauncherArguments recognizes persistent macOS temp unix socket flags", () => {
	const parsed = parseLauncherArguments([
		"--allow-macos-temp-unix-sockets-permanently",
		"--",
		"--model",
		"x/y",
	]);
	assert.equal(parsed.allowMacosTempUnixSocketsPermanently, true);
	assert.equal(parsed.disallowMacosTempUnixSocketsPermanently, false);
	assert.deepEqual(parsed.piArgs, ["--model", "x/y"]);
});

test("parseLauncherArguments rejects conflicting persistent macOS temp unix socket flags", () => {
	assert.throws(
		() =>
			parseLauncherArguments([
				"--allow-macos-temp-unix-sockets-permanently",
				"--disallow-macos-temp-unix-sockets-permanently",
			]),
		/cannot be used together/,
	);
});

test("resolveAgentDir defaults to ~/.pi/agent", () => {
	const resolved = resolveAgentDir({ env: {}, homeDir: "/Users/test" });
	assert.equal(resolved, "/Users/test/.pi/agent");
});

test("resolveAgentDir respects PI_CODING_AGENT_DIR with tilde expansion", () => {
	const resolved = resolveAgentDir({
		env: { [PI_AGENT_DIR_ENV]: "~/custom-agent" },
		homeDir: "/Users/test",
	});
	assert.equal(resolved, "/Users/test/custom-agent");
});

test("resolveFencePaths returns Fence base, preset, and metadata paths", () => {
	const paths = resolveFencePaths({ env: {}, homeDir: "/Users/test" });
	assert.equal(paths.fenceBaseConfigPath, "/Users/test/.config/fence/fence.json");
	assert.equal(paths.fenceDirectoryPath, "/Users/test/.pi/agent/fence");
	assert.equal(paths.presetsDirectoryPath, "/Users/test/.pi/agent/fence/presets");
	assert.equal(
		paths.defaultPresetPath,
		`/Users/test/.pi/agent/fence/presets/${DEFAULT_PRESET_FILE_NAME}`,
	);
	assert.equal(paths.selectionPath, `/Users/test/.pi/agent/fence/${SELECTION_FILE_NAME}`);
	assert.equal(paths.preferencesPath, "/Users/test/.pi/agent/pi-fenced/preferences.json");
});

test("ensureBootstrapConfigs writes default preset inventory once and then stays idempotent", () => {
	const createdFiles = new Set<string>();
	const writes: Array<{ path: string; content: string }> = [];
	const mkdirs: string[] = [];

	const fileOps = {
		existsSync: (pathValue: string) => createdFiles.has(pathValue),
		mkdirSync: (pathValue: string) => {
			mkdirs.push(pathValue);
		},
		writeFileSync: (pathValue: string, content: string) => {
			createdFiles.add(pathValue);
			writes.push({ path: pathValue, content });
		},
	};

	const paths = {
		fenceBaseConfigPath: "/Users/test/.config/fence/fence.json",
		defaultPresetPath: `/Users/test/.pi/agent/fence/presets/${DEFAULT_PRESET_FILE_NAME}`,
		selectionPath: `/Users/test/.pi/agent/fence/${SELECTION_FILE_NAME}`,
		preferencesPath: "/Users/test/.pi/agent/pi-fenced/preferences.json",
	};

	const first = ensureBootstrapConfigs(paths, fileOps);
	const second = ensureBootstrapConfigs(paths, fileOps);

	assert.deepEqual(first, {
		createdFenceBaseConfig: true,
		createdDefaultPreset: true,
		createdSelectionMetadata: true,
	});
	assert.deepEqual(second, {
		createdFenceBaseConfig: false,
		createdDefaultPreset: false,
		createdSelectionMetadata: false,
	});
	assert.deepEqual(writes, [
		{ path: paths.fenceBaseConfigPath, content: FENCE_BASE_BOOTSTRAP_CONTENT },
		{ path: paths.defaultPresetPath, content: DEFAULT_PRESET_BOOTSTRAP_CONTENT },
		{ path: paths.selectionPath, content: '{\n  "selectedPreset": "default-configuration"\n}\n' },
	]);
	assert.deepEqual(mkdirs, [
		"/Users/test/.config/fence",
		"/Users/test/.pi/agent/fence/presets",
		"/Users/test/.pi/agent/fence",
	]);
});

function createGlobalPaths() {
	return {
		agentDir: "/Users/test/.pi/agent",
		fenceBaseConfigPath: "/Users/test/.config/fence/fence.json",
		fenceDirectoryPath: "/Users/test/.pi/agent/fence",
		presetsDirectoryPath: "/Users/test/.pi/agent/fence/presets",
		defaultPresetPath: "/Users/test/.pi/agent/fence/presets/default-configuration.json",
		selectionPath: "/Users/test/.pi/agent/fence/selection.json",
		preferencesPath: "/Users/test/.pi/agent/pi-fenced/preferences.json",
	};
}

function createResolvedPreset() {
	return {
		presetName: "default-configuration",
		presetPath: "/Users/test/.pi/agent/fence/presets/default-configuration.json",
	};
}

test("buildLaunchSpec builds fenced invocation", () => {
	const spec = buildLaunchSpec({
		withoutFence: false,
		fenceMonitor: true,
		configPath: "/Users/test/.pi/agent/fence/presets/default-configuration.json",
		piArgs: ["--model", "x/y"],
		baseEnv: { PATH: "x" },
	});

	assert.equal(spec.command, "fence");
	assert.deepEqual(spec.args, [
		"-m",
		"--settings",
		"/Users/test/.pi/agent/fence/presets/default-configuration.json",
		"--",
		"pi",
		"--model",
		"x/y",
	]);
	assert.equal(spec.env.PI_FENCED_LAUNCHER, "1");
	assert.equal(spec.env.NODE_USE_ENV_PROXY, "1");
});

test("buildLaunchSpec builds unfenced invocation", () => {
	const spec = buildLaunchSpec({
		withoutFence: true,
		fenceMonitor: false,
		piArgs: ["--model", "x/y"],
		baseEnv: { PATH: "x" },
	});

	assert.equal(spec.command, "pi");
	assert.deepEqual(spec.args, ["--model", "x/y"]);
	assert.equal(spec.env.PI_FENCED_LAUNCHER, "1");
	assert.equal(spec.env.NODE_USE_ENV_PROXY, "1");
});

test("buildLaunchSpec preserves caller-provided NODE_USE_ENV_PROXY", () => {
	const spec = buildLaunchSpec({
		withoutFence: false,
		fenceMonitor: false,
		configPath: "/Users/test/.pi/agent/fence/presets/default-configuration.json",
		piArgs: ["hello"],
		baseEnv: {
			PATH: "x",
			NODE_USE_ENV_PROXY: "0",
		},
	});

	assert.equal(spec.env.NODE_USE_ENV_PROXY, "0");
});

test("validateFenceConfig passes when validator succeeds", () => {
	validateFenceConfig("/tmp/a.json", {}, () => ({ exitCode: 0, stderr: "", stdout: "ok" }));
});

test("validateFenceConfig throws when validator fails", () => {
	assert.throws(
		() =>
			validateFenceConfig("/tmp/a.json", {}, () => ({
				exitCode: 2,
				stderr: "invalid config",
				stdout: "",
			})),
		/invalid config/,
	);
});

test("uses the selected Fence for validation and launch", (t) => {
	const root = createPiTempRoot("fence-launch-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const executable = join(root, "local build", "fence ; literal");
	const alias = join(root, "fence-link");
	const logPath = join(root, "calls.jsonl");
	writeRecordingFence(executable, logPath);
	symlinkSync(executable, alias);
	const env = {
		PATH: dirname(process.execPath),
		PI_FENCED_FENCE_BIN: alias,
		NODE_USE_ENV_PROXY: "0",
		TEST_FENCE_MARKER: "startup context",
	};
	let protectedPaths: string[] = [];
	let settingsPath = "";

	const exitCode = runPiFenced({
		argv: ["--fence-monitor", "--", "--model", "provider/model", "hello world"],
		env,
		dependencies: {
			warn: () => {},
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			prepareMacosFenceTmpDir: () => ({ path: "/tmp/fence", created: false, permissionsAdjusted: false }),
			writeLockedSettingsFile: (input) => {
				const result = writeLockedSettingsFile({ ...input, runtimeRoot: root });
				protectedPaths = result.protectedWritePaths;
				settingsPath = result.settingsPath;
				return result;
			},
			createActiveLaunchStatePath: () => join(root, "state.json"),
		},
	});

	const selected = realpathSync(executable);
	const calls = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(exitCode, 0);
	assert.deepEqual(calls, [
		{ args: ["config", "show", "--settings", settingsPath], selected, marker: "startup context" },
		{ args: ["-m", "--settings", settingsPath, "--", "pi", "--model", "provider/model", "hello world"], selected, marker: "startup context" },
	]);
	assert.ok(protectedPaths.includes(selected));
	assert.ok(!protectedPaths.includes(dirname(selected)));
	assert.equal(env.PI_FENCED_FENCE_BIN, alias);
	assert.equal(existsSync(settingsPath), false);
});

test("reports a missing selected Fence without running the PATH alternative", (t) => {
	const root = createPiTempRoot("fence-validation-missing-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const logPath = join(root, "fallback.jsonl");
	writeRecordingFence(join(root, "fence"), logPath);
	const missing = join(root, "missing-fence");

	assert.throws(() => validateFenceConfig(join(root, "config.json"), {
		PI_FENCED_FENCE_BIN: missing,
		PATH: `${root}:${dirname(process.execPath)}`,
	}), { code: "ENOENT", path: missing });
	assert.equal(existsSync(logPath), false);
});

test("rejects invalid selection before launching Pi", () => {
	assert.throws(() => runPiFenced({
		argv: [],
		env: { PI_FENCED_FENCE_BIN: "", PATH: "/bin" },
		dependencies: {
			validateFenceConfig: () => assert.fail("must not validate with another Fence"),
			runLaunchSpec: () => assert.fail("must not launch Pi"),
			ensureBootstrapConfigs: () => assert.fail("must fail before bootstrap"),
		},
	}), /PI_FENCED_FENCE_BIN/);
});

test("keeps unfenced launches independent of Fence selection", (t) => {
	const root = createPiTempRoot("fence-unfenced-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const exitCode = runPiFenced({
		argv: ["--without-fence", "--allow-self-modify", "--", "hello"],
		env: { PI_FENCED_FENCE_BIN: "", PATH: "/missing" },
		dependencies: {
			warn: () => {},
			resolveFenceExecutablePath: () => assert.fail("must not resolve Fence"),
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			validateFenceConfig: () => assert.fail("must not validate with Fence"),
			createActiveLaunchStatePath: () => join(root, "state.json"),
			runLaunchSpec: (spec) => {
				assert.equal(spec.command, "pi");
				assert.deepEqual(spec.args, ["hello"]);
				return { exitCode: 3 };
			},
		},
	});
	assert.equal(exitCode, 3);
});

test("runPiFenced uses locked runtime settings in fenced mode by default", () => {
	const warnings: string[] = [];
	const events: string[] = [];
	const buildInputs: Array<{
		withoutFence: boolean;
		fenceMonitor: boolean;
		configPath?: string;
		piArgs: string[];
		baseEnv?: NodeJS.ProcessEnv;
	}> = [];

	const exitCode = runPiFenced({
		argv: ["--fence-monitor", "--", "--model", "provider/model"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: (message) => warnings.push(message),
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {
				events.push("bootstrap");
			},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			writeLauncherPreferences: () => {},
			getPlatform: () => "darwin",
			prepareMacosFenceTmpDir: () => {
				events.push("prepare-macos-fence-tmpdir");
				return {
					path: "/tmp/fence",
					created: false,
					permissionsAdjusted: false,
				};
			},
			writeLockedSettingsFile: () => {
				events.push("lock");
				return {
					settingsPath: TEST_LOCKED_SETTINGS_PATH,
					protectedWritePaths: [],
				};
			},
			validateFenceConfig: (pathValue) => {
				events.push(`validate:${pathValue}`);
			},
			buildLaunchSpec: (input) => {
				buildInputs.push(input);
				return { command: "fence", args: ["--settings", input.configPath ?? ""], env: {} };
			},
			runLaunchSpec: () => ({
				exitCode: 7,
			}),
		},
	});

	assert.equal(exitCode, 7);
	assert.deepEqual(warnings, []);
	assert.deepEqual(events, [
		"bootstrap",
		"prepare-macos-fence-tmpdir",
		"lock",
		`validate:${TEST_LOCKED_SETTINGS_PATH}`,
	]);
	assert.equal(buildInputs.length, 1);
	assert.deepEqual(buildInputs[0], {
		withoutFence: false,
		fenceMonitor: true,
		configPath: TEST_LOCKED_SETTINGS_PATH,
		piArgs: ["--model", "provider/model"],
		baseEnv: { PATH: "/bin", PI_FENCED_FENCE_BIN: "/test/fence" },
	});
});

test("runPiFenced skips macOS fence tmp preparation outside fenced macOS launches", () => {
	let prepareCalls = 0;

	const linuxExitCode = runPiFenced({
		argv: ["--", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			writeLauncherPreferences: () => {},
			getPlatform: () => "linux",
			prepareMacosFenceTmpDir: () => {
				prepareCalls += 1;
				return {
					path: "/tmp/fence",
					created: false,
					permissionsAdjusted: false,
				};
			},
			writeLockedSettingsFile: () => ({
				settingsPath: TEST_LOCKED_SETTINGS_PATH,
				protectedWritePaths: [],
			}),
			validateFenceConfig: () => {},
			buildLaunchSpec: () => ({ command: "fence", args: [], env: {} }),
			runLaunchSpec: () => ({ exitCode: 0 }),
		},
	});

	const withoutFenceExitCode = runPiFenced({
		argv: ["--without-fence", "--allow-self-modify", "--", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			writeLauncherPreferences: () => {},
			getPlatform: () => "darwin",
			prepareMacosFenceTmpDir: () => {
				prepareCalls += 1;
				return {
					path: "/tmp/fence",
					created: false,
					permissionsAdjusted: false,
				};
			},
			writeLockedSettingsFile: () => ({
				settingsPath: TEST_LOCKED_SETTINGS_PATH,
				protectedWritePaths: [],
			}),
			validateFenceConfig: () => {},
			buildLaunchSpec: () => ({ command: "pi", args: [], env: {} }),
			runLaunchSpec: () => ({ exitCode: 0 }),
		},
	});

	assert.equal(linuxExitCode, 0);
	assert.equal(withoutFenceExitCode, 0);
	assert.equal(prepareCalls, 0);
});

test("runPiFenced warns when macOS fence tmp directory cannot be adjusted", () => {
	const warnings: string[] = [];

	const exitCode = runPiFenced({
		argv: ["--", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: (message) => warnings.push(message),
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			writeLauncherPreferences: () => {},
			getPlatform: () => "darwin",
			prepareMacosFenceTmpDir: () => ({
				path: "/tmp/fence",
				created: false,
				permissionsAdjusted: false,
				warningMessage: "/tmp/fence is owned by uid 777 with mode 700; launcher cannot adjust it for current uid 501.",
			}),
			writeLockedSettingsFile: () => ({
				settingsPath: TEST_LOCKED_SETTINGS_PATH,
				protectedWritePaths: [],
			}),
			validateFenceConfig: () => {},
			buildLaunchSpec: () => ({ command: "fence", args: [], env: {} }),
			runLaunchSpec: () => ({ exitCode: 0 }),
		},
	});

	assert.equal(exitCode, 0);
	assert.deepEqual(warnings, [
		"/tmp/fence is owned by uid 777 with mode 700; launcher cannot adjust it for current uid 501.",
	]);
});

test("runPiFenced removes generated locked settings file on exit", () => {
	const runtimeRoot = createPiTempRoot("pi-fenced-launcher-cleanup-");
	const settingsPath = join(runtimeRoot, "runtime", "launcher-locked-settings.test.json");

	try {
		const exitCode = runPiFenced({
			argv: ["--", "hello"],
			env: { PATH: "/bin" },
			dependencies: {
				warn: () => {},
				resolveFenceExecutablePath: () => "/test/fence",
				resolveFencePaths: () => createGlobalPaths(),
				ensureBootstrapConfigs: () => {},
				resolveSelectedGlobalPreset: () => createResolvedPreset(),
				readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
				writeLauncherPreferences: () => {},
				getPlatform: () => "darwin",
				prepareMacosFenceTmpDir: () => ({
					path: "/tmp/fence",
					created: false,
					permissionsAdjusted: false,
				}),
				writeLockedSettingsFile: () => {
					mkdirSync(dirname(settingsPath), { recursive: true });
					writeFileSync(settingsPath, "{}\n", "utf-8");
					return {
						settingsPath,
						protectedWritePaths: [],
					};
				},
				validateFenceConfig: () => {},
				buildLaunchSpec: (input) => ({ command: "fence", args: [input.configPath ?? ""], env: {} }),
				runLaunchSpec: () => ({ exitCode: 0 }),
			},
		});

		assert.equal(exitCode, 0);
		assert.equal(existsSync(settingsPath), false);
	} finally {
		rmSync(runtimeRoot, { recursive: true, force: true });
	}
});

test("runPiFenced skips locked settings when unlock flag is enabled", () => {
	const warnings: string[] = [];
	let lockCalls = 0;
	let validateCalls: string[] = [];

	const exitCode = runPiFenced({
		argv: ["--allow-self-modify", "--", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: (message) => warnings.push(message),
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			writeLauncherPreferences: () => {},
			getPlatform: () => "darwin",
			prepareMacosFenceTmpDir: () => ({
				path: "/tmp/fence",
				created: false,
				permissionsAdjusted: false,
			}),
			writeLockedSettingsFile: () => {
				lockCalls += 1;
				return {
					settingsPath: TEST_LOCKED_SETTINGS_PATH,
					protectedWritePaths: [],
				};
			},
			validateFenceConfig: (pathValue) => {
				validateCalls.push(pathValue);
			},
			buildLaunchSpec: (input) => ({ command: "fence", args: [input.configPath ?? ""], env: {} }),
			runLaunchSpec: () => ({ exitCode: 0 }),
		},
	});

	assert.equal(exitCode, 0);
	assert.equal(lockCalls, 0);
	assert.deepEqual(validateCalls, ["/Users/test/.pi/agent/fence/presets/default-configuration.json"]);
	assert.match(warnings.join("\n"), /SELF-MODIFY UNLOCKED/);
});

test("runPiFenced uses runtime overlay when persistent macOS pasteboard access is enabled", () => {
	const warnings: string[] = [];
	const writePreferenceCalls: Array<{ pathValue: string; value: boolean }> = [];
	const lockInputs: Array<{
		launcherPreferencesPath?: string;
		includeDenyWrite?: boolean;
		enableMacosPasteboard?: boolean;
		allowUnixSockets?: string[];
	}> = [];
	const validateCalls: string[] = [];

	const exitCode = runPiFenced({
		argv: ["--allow-self-modify", "--allow-macos-pasteboard-permanently", "--", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: (message) => warnings.push(message),
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			writeLauncherPreferences: (pathValue, preferences) => {
				writePreferenceCalls.push({
					pathValue,
					value: preferences.allowMacosPasteboard,
				});
			},
			getPlatform: () => "darwin",
			prepareMacosFenceTmpDir: () => ({
				path: "/tmp/fence",
				created: false,
				permissionsAdjusted: false,
			}),
			writeLockedSettingsFile: (input) => {
				lockInputs.push({
					launcherPreferencesPath: input.launcherPreferencesPath,
					includeDenyWrite: input.includeDenyWrite,
					enableMacosPasteboard: input.enableMacosPasteboard,
					allowUnixSockets: input.allowUnixSockets,
				});
				return {
					settingsPath: TEST_LOCKED_SETTINGS_PATH,
					protectedWritePaths: [],
				};
			},
			validateFenceConfig: (pathValue) => {
				validateCalls.push(pathValue);
			},
			buildLaunchSpec: (input) => ({ command: "fence", args: [input.configPath ?? ""], env: {} }),
			runLaunchSpec: () => ({ exitCode: 0 }),
		},
	});

	assert.equal(exitCode, 0);
	assert.deepEqual(writePreferenceCalls, [
		{
			pathValue: "/Users/test/.pi/agent/pi-fenced/preferences.json",
			value: true,
		},
	]);
	assert.deepEqual(lockInputs, [
		{
			launcherPreferencesPath: "/Users/test/.pi/agent/pi-fenced/preferences.json",
			includeDenyWrite: false,
			enableMacosPasteboard: true,
			allowUnixSockets: [],
		},
	]);
	assert.deepEqual(validateCalls, [TEST_LOCKED_SETTINGS_PATH]);
	assert.match(warnings.join("\n"), /SELF-MODIFY UNLOCKED/);
	assert.match(
		warnings.join("\n"),
		/macOS pasteboard access permanently enabled for future fenced runs/,
	);
	assert.match(warnings.join("\n"), /macOS pasteboard access active for this fenced run/);
});

test("runPiFenced uses runtime overlay when persistent macOS temp unix socket access is enabled", () => {
	const warnings: string[] = [];
	const writePreferenceCalls: Array<{ pathValue: string; value: boolean }> = [];
	const lockInputs: Array<{
		launcherPreferencesPath?: string;
		includeDenyWrite?: boolean;
		enableMacosPasteboard?: boolean;
		allowUnixSockets?: string[];
	}> = [];
	const validateCalls: string[] = [];

	const exitCode = runPiFenced({
		argv: ["--allow-self-modify", "--allow-macos-temp-unix-sockets-permanently", "--", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: (message) => warnings.push(message),
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			writeLauncherPreferences: (pathValue, preferences) => {
				writePreferenceCalls.push({
					pathValue,
					value: preferences.allowMacosTempUnixSockets,
				});
			},
			getPlatform: () => "darwin",
			getHostTmpDir: () => "/var/folders/test/T",
			prepareMacosFenceTmpDir: () => ({
				path: "/tmp/fence",
				created: false,
				permissionsAdjusted: false,
			}),
			writeLockedSettingsFile: (input) => {
				lockInputs.push({
					launcherPreferencesPath: input.launcherPreferencesPath,
					includeDenyWrite: input.includeDenyWrite,
					enableMacosPasteboard: input.enableMacosPasteboard,
					allowUnixSockets: input.allowUnixSockets,
				});
				return {
					settingsPath: TEST_LOCKED_SETTINGS_PATH,
					protectedWritePaths: [],
				};
			},
			validateFenceConfig: (pathValue) => {
				validateCalls.push(pathValue);
			},
			buildLaunchSpec: (input) => ({ command: "fence", args: [input.configPath ?? ""], env: {} }),
			runLaunchSpec: () => ({ exitCode: 0 }),
		},
	});

	assert.equal(exitCode, 0);
	assert.deepEqual(writePreferenceCalls, [
		{
			pathValue: "/Users/test/.pi/agent/pi-fenced/preferences.json",
			value: true,
		},
	]);
	assert.deepEqual(lockInputs, [
		{
			launcherPreferencesPath: "/Users/test/.pi/agent/pi-fenced/preferences.json",
			includeDenyWrite: false,
			enableMacosPasteboard: false,
			allowUnixSockets: ["/var/folders/test/T"],
		},
	]);
	assert.deepEqual(validateCalls, [TEST_LOCKED_SETTINGS_PATH]);
	assert.match(warnings.join("\n"), /SELF-MODIFY UNLOCKED/);
	assert.match(
		warnings.join("\n"),
		/macOS temp Unix socket access permanently enabled for future fenced runs/,
	);
	assert.match(warnings.join("\n"), /macOS temp Unix socket access active for this fenced run/);
});

test("runPiFenced refuses --without-fence unless unlock flag is provided", () => {
	assert.throws(
		() =>
			runPiFenced({
				argv: ["--without-fence", "--", "hello"],
				env: { PATH: "/bin" },
				dependencies: {
					resolveFenceExecutablePath: () => "/test/fence",
					resolveFencePaths: () => createGlobalPaths(),
					ensureBootstrapConfigs: () => {},
					resolveSelectedGlobalPreset: () => createResolvedPreset(),
					readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
					writeLauncherPreferences: () => {},
					getPlatform: () => "darwin",
					writeLockedSettingsFile: () => ({
						settingsPath: TEST_LOCKED_SETTINGS_PATH,
						protectedWritePaths: [],
					}),
					validateFenceConfig: () => {},
					buildLaunchSpec: () => ({ command: "pi", args: [], env: {} }),
					runLaunchSpec: () => ({ exitCode: 0 }),
				},
			}),
		/--without-fence requires --allow-self-modify/,
	);
});

test("runPiFenced allows --without-fence when unlock flag is provided", () => {
	const warnings: string[] = [];
	let validateCalls = 0;
	let bootstrapCalls = 0;
	const buildInputs: Array<{ withoutFence: boolean; fenceMonitor: boolean }> = [];

	const exitCode = runPiFenced({
		argv: ["--without-fence", "--allow-self-modify", "--fence-monitor", "--", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: (message) => warnings.push(message),
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {
				bootstrapCalls += 1;
			},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			writeLauncherPreferences: () => {},
			getPlatform: () => "darwin",
			prepareMacosFenceTmpDir: () => ({
				path: "/tmp/fence",
				created: false,
				permissionsAdjusted: false,
			}),
			writeLockedSettingsFile: () => ({
				settingsPath: TEST_LOCKED_SETTINGS_PATH,
				protectedWritePaths: [],
			}),
			validateFenceConfig: () => {
				validateCalls += 1;
			},
			buildLaunchSpec: (input) => {
				buildInputs.push({
					withoutFence: input.withoutFence,
					fenceMonitor: input.fenceMonitor,
				});
				return { command: "pi", args: input.piArgs, env: {} };
			},
			runLaunchSpec: () => ({ exitCode: 0 }),
		},
	});

	assert.equal(exitCode, 0);
	assert.equal(bootstrapCalls, 1);
	assert.equal(validateCalls, 0);
	assert.deepEqual(buildInputs, [{ withoutFence: true, fenceMonitor: false }]);
	assert.match(warnings[0], /--fence-monitor ignored in --without-fence mode/);
	assert.match(warnings.join("\n"), /SELF-MODIFY UNLOCKED/);
});
