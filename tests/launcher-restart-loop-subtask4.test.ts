import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { runPiFencedApply } from "../apply/pi-fenced-apply.ts";
import { ApplyArtifacts } from "../apply/apply-artifacts.ts";
import { controlledArtifactWorker } from "./artifact-worker-fixture.ts";
import { dirname, join } from "node:path";
import test from "node:test";
import type { ApplyOutcome } from "../apply/outcome.ts";
import { createActiveLaunchStatePath } from "../launcher/active-launch-state.ts";
import {
	buildRelaunchPiArgs,
	runPiFencedWithRestartLoop,
	stripSessionSelectorArgs,
} from "../launcher/pi-fenced.ts";
import { resolvePiFencedRoot } from "../runtime-root.ts";
import { TEST_TMPDIR, createPiTempRoot, piTmpPath } from "./tmp-paths.ts";
import { writeLockedSettingsFile } from "../launcher/self-protection.ts";
import { runLaunchSpec } from "../launcher/run-under-fence.ts";
import { writeRecordingFence } from "./fence-executable-fixture.ts";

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

const TEST_RUNTIME_ROOT = resolvePiFencedRoot({
	tmpParentDir: TEST_TMPDIR,
	uid: typeof process.getuid === "function" ? process.getuid() : 501,
});
const TEST_LOCKED_SETTINGS_PATH = `${TEST_RUNTIME_ROOT}/runtime/launcher-locked-settings.json`;
const TEST_CURRENT_SESSION_PATH = piTmpPath("sessions", "current.jsonl");

function createTestActiveLaunchStatePath(runId: string): string {
	return createActiveLaunchStatePath({ runtimeRoot: TEST_RUNTIME_ROOT, runId });
}

test("keeps the selected Fence across apply and restart", async (t) => {
	const root = createPiTempRoot("fence-restart-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const executable = join(root, "original", "fence");
	const replacement = join(root, "replacement", "fence");
	const alias = join(root, "fence-link");
	const logPath = join(root, "original.jsonl");
	const replacementLog = join(root, "replacement.jsonl");
	writeRecordingFence(executable, logPath);
	writeRecordingFence(replacement, replacementLog);
	symlinkSync(executable, alias);
	const selected = realpathSync(executable);
	const env = { PATH: dirname(process.execPath), PI_FENCED_FENCE_BIN: alias };
	const applySelections: Array<string | undefined> = [];
	let launchCalls = 0;
	let applyCalls = 0;

	const exitCode = await runPiFencedWithRestartLoop({
		argv: ["--", "--no-session", "hello"],
		env,
		dependencies: {
			warn: () => {},
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: false }),
			prepareMacosFenceTmpDir: () => ({ path: "/tmp/fence", created: false, permissionsAdjusted: false }),
			writeLockedSettingsFile: (input) => writeLockedSettingsFile({ ...input, runtimeRoot: root }),
			createActiveLaunchStatePath: () => join(root, "state.json"),
			runLaunchSpec: (spec) => {
				launchCalls += 1;
				assert.ok(launchCalls <= 2, "restart loop must terminate");
				return runLaunchSpec(spec);
			},
			runPiFencedApply: async ({ env: applyEnv }) => {
				applySelections.push(applyEnv.PI_FENCED_FENCE_BIN);
				applyCalls += 1;
				if (applyCalls === 1) {
					unlinkSync(alias);
					symlinkSync(replacement, alias);
					env.PI_FENCED_FENCE_BIN = "";
					return { type: "applied", requestId: "selection-test", message: "Applied" };
				}
				return { type: "no-request", message: "No pending request" };
			},
		},
	});

	const calls = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(exitCode, 0);
	assert.equal(applyCalls, 2);
	assert.equal(calls.length, 4);
	assert.deepEqual(applySelections, [selected, selected]);
	assert.equal(realpathSync(alias), realpathSync(replacement));
	assert.deepEqual(calls.map((call) => call.selected), [selected, selected, selected, selected]);
	assert.deepEqual(calls[0], calls[2]);
	assert.deepEqual(calls[1], calls[3]);
	assert.deepEqual(calls[0].args.slice(0, 3), ["config", "show", "--settings"]);
	assert.deepEqual(calls[1].args.slice(2), ["--", "pi", "--no-session", "hello"]);
	assert.equal(existsSync(replacementLog), false);
});

test("stripSessionSelectorArgs removes session selector arguments only", () => {
	assert.deepEqual(
		stripSessionSelectorArgs([
			"--model",
			"provider/model",
			"--continue",
			"--session",
			"/tmp/a.jsonl",
			"--session=/tmp/b.jsonl",
			"-r",
			"--fork",
			"/tmp/fork.jsonl",
			"--fork=/tmp/fork2.jsonl",
			"hello",
		]),
		["--model", "provider/model", "hello"],
	);
});

test("buildRelaunchPiArgs injects tracked session and preserves non-session args", () => {
	assert.deepEqual(
		buildRelaunchPiArgs(
			["--model", "provider/model", "--continue", "hello"],
			TEST_CURRENT_SESSION_PATH,
		),
		["--session", TEST_CURRENT_SESSION_PATH, "--model", "provider/model", "hello"],
	);
});

test("buildRelaunchPiArgs keeps original args when --no-session is enabled", () => {
	assert.deepEqual(
		buildRelaunchPiArgs(
			["--no-session", "--model", "provider/model", "hello"],
			TEST_CURRENT_SESSION_PATH,
		),
		["--no-session", "--model", "provider/model", "hello"],
	);
});

test("runPiFencedWithRestartLoop returns PI exit code when no request is pending", async () => {
	const warnings: string[] = [];
	const launchInputs: any[] = [];
	let launchCalls = 0;
	let applyCalls = 0;
	let bootstrapCalls = 0;
	let validateCalls = 0;
	let lockCalls = 0;

	const exitCode = await runPiFencedWithRestartLoop({
		argv: ["--", "--model", "provider/model"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: (message) => warnings.push(message),
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {
				bootstrapCalls += 1;
			},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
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
			validateFenceConfig: () => {
				validateCalls += 1;
			},
			buildLaunchSpec: (input) => {
				launchInputs.push(input);
				return { command: "fence", args: [], env: {} };
			},
			runLaunchSpec: () => {
				launchCalls += 1;
				return { exitCode: 17 };
			},
			runPiFencedApply: async (): Promise<ApplyOutcome> => {
				applyCalls += 1;
				return {
					type: "no-request",
					message: "No pending apply requests.",
				};
			},
		},
	});

	assert.equal(exitCode, 17);
	assert.equal(launchCalls, 1);
	assert.equal(applyCalls, 1);
	assert.equal(bootstrapCalls, 1);
	assert.equal(lockCalls, 1);
	assert.equal(validateCalls, 1);
	assert.equal(warnings.length, 0);
	assert.equal(launchInputs.length, 1);
	assert.deepEqual(launchInputs[0], {
		withoutFence: false,
		fenceMonitor: false,
		configPath: TEST_LOCKED_SETTINGS_PATH,
		piArgs: ["--model", "provider/model"],
		baseEnv: { PATH: "/bin", PI_FENCED_FENCE_BIN: "/test/fence" },
	});
});

test("runPiFencedWithRestartLoop restarts after applied request", async () => {
	const warnings: string[] = [];
	const launchInputs: any[] = [];
	const applyOutcomes: ApplyOutcome[] = [
		{
			type: "applied",
			requestId: "r1",
			message: "Applied request r1.",
		},
		{
			type: "no-request",
			message: "No pending apply requests.",
		},
	];

	let launchCalls = 0;
	let applyCalls = 0;

	const exitCode = await runPiFencedWithRestartLoop({
		argv: ["--fence-monitor", "--", "--model", "provider/model"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: (message) => warnings.push(message),
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			prepareMacosFenceTmpDir: () => ({
				path: "/tmp/fence",
				created: false,
				permissionsAdjusted: false,
			}),
			writeLockedSettingsFile: () => ({
				settingsPath: TEST_LOCKED_SETTINGS_PATH,
				protectedWritePaths: [],
			}),
			validateFenceConfig: () => {},
			buildLaunchSpec: (input) => {
				launchInputs.push(input);
				return { command: "fence", args: [], env: {} };
			},
			runLaunchSpec: () => {
				const exitCodes = [3, 0];
				const exit = exitCodes[launchCalls] ?? 0;
				launchCalls += 1;
				return { exitCode: exit };
			},
			runPiFencedApply: async (): Promise<ApplyOutcome> => {
				const outcome = applyOutcomes[applyCalls] ?? {
					type: "no-request",
					message: "No pending apply requests.",
				};
				applyCalls += 1;
				return outcome;
			},
		},
	});

	assert.equal(exitCode, 0);
	assert.equal(launchCalls, 2);
	assert.equal(applyCalls, 2);
	assert.equal(launchInputs.length, 2);
	assert.deepEqual(launchInputs[0], launchInputs[1]);
	assert.match(warnings.join("\n"), /apply outcome \[applied\]/);
});

test("runPiFencedWithRestartLoop keeps original preset across automatic restart", async () => {
	const buildInputs: Array<{ configPath?: string }> = [];
	let applyCalls = 0;
	let selectedPresetPath = "/Users/test/.pi/agent/fence/presets/strict.json";
	let resolveCalls = 0;

	const exitCode = await runPiFencedWithRestartLoop({
		argv: ["--without-fence", "--allow-self-modify", "--", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: () => {},
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => {
				resolveCalls += 1;
				return {
					presetName: selectedPresetPath.includes("strict") ? "strict" : "travel",
					presetPath: selectedPresetPath,
				};
			},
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
			validateFenceConfig: () => {},
			buildLaunchSpec: (input) => {
				buildInputs.push({ configPath: input.configPath });
				return { command: "pi", args: input.piArgs, env: {} };
			},
			runLaunchSpec: () => ({ exitCode: 0 }),
			runPiFencedApply: async (): Promise<ApplyOutcome> => {
				applyCalls += 1;
				if (applyCalls === 1) {
					selectedPresetPath = "/Users/test/.pi/agent/fence/presets/travel.json";
					return {
						type: "applied",
						requestId: "r1",
						message: "Applied request r1.",
					};
				}
				return {
					type: "no-request",
					message: "No pending apply requests.",
				};
			},
		},
	});

	assert.equal(exitCode, 0);
	assert.equal(resolveCalls, 1);
	assert.deepEqual(buildInputs, [
		{ configPath: "/Users/test/.pi/agent/fence/presets/strict.json" },
		{ configPath: "/Users/test/.pi/agent/fence/presets/strict.json" },
	]);
});

test("runPiFencedWithRestartLoop resumes tracked session on restart", async () => {
	const buildInputs: Array<{ piArgs: string[] }> = [];
	let applyCalls = 0;

	const exitCode = await runPiFencedWithRestartLoop({
		argv: ["--", "--model", "provider/model", "--continue", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: () => {},
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			prepareMacosFenceTmpDir: () => ({
				path: "/tmp/fence",
				created: false,
				permissionsAdjusted: false,
			}),
			writeLockedSettingsFile: () => ({
				settingsPath: TEST_LOCKED_SETTINGS_PATH,
				protectedWritePaths: [],
			}),
			validateFenceConfig: () => {},
			createActiveLaunchStatePath: () =>
				createTestActiveLaunchStatePath("launcher-test-resume"),
			readActiveLaunchSessionPath: () => TEST_CURRENT_SESSION_PATH,
			buildLaunchSpec: (input) => {
				buildInputs.push({ piArgs: input.piArgs });
				return { command: "fence", args: [], env: {} };
			},
			runLaunchSpec: () => ({ exitCode: 0 }),
			runPiFencedApply: async (): Promise<ApplyOutcome> => {
				applyCalls += 1;
				if (applyCalls === 1) {
					return {
						type: "applied",
						requestId: "r1",
						message: "Applied request r1.",
					};
				}
				return {
					type: "no-request",
					message: "No pending apply requests.",
				};
			},
		},
	});

	assert.equal(exitCode, 0);
	assert.deepEqual(buildInputs, [
		{ piArgs: ["--model", "provider/model", "--continue", "hello"] },
		{
			piArgs: [
				"--session",
				TEST_CURRENT_SESSION_PATH,
				"--model",
				"provider/model",
				"hello",
			],
		},
	]);
});

test("runPiFencedWithRestartLoop uses persistent macOS pasteboard overlay across restart", async () => {
	const buildInputs: Array<{ configPath?: string; piArgs: string[] }> = [];
	const lockInputs: Array<{
		launcherPreferencesPath?: string;
		includeDenyWrite?: boolean;
		enableMacosPasteboard?: boolean;
		allowUnixSockets?: string[];
	}> = [];
	let applyCalls = 0;

	const exitCode = await runPiFencedWithRestartLoop({
		argv: ["--", "--model", "provider/model", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: () => {},
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: true, allowMacosTempUnixSockets: false }),
			writeLauncherPreferences: () => {},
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
			validateFenceConfig: () => {},
			buildLaunchSpec: (input) => {
				buildInputs.push({ configPath: input.configPath, piArgs: input.piArgs });
				return { command: "fence", args: [], env: {} };
			},
			runLaunchSpec: () => ({ exitCode: 0 }),
			runPiFencedApply: async (): Promise<ApplyOutcome> => {
				applyCalls += 1;
				if (applyCalls === 1) {
					return {
						type: "applied",
						requestId: "r1",
						message: "Applied request r1.",
					};
				}
				return {
					type: "no-request",
					message: "No pending apply requests.",
				};
			},
		},
	});

	assert.equal(exitCode, 0);
	assert.deepEqual(lockInputs, [
		{
			launcherPreferencesPath: "/Users/test/.pi/agent/pi-fenced/preferences.json",
			includeDenyWrite: true,
			enableMacosPasteboard: true,
			allowUnixSockets: [],
		},
	]);
	assert.deepEqual(buildInputs, [
		{
			configPath: TEST_LOCKED_SETTINGS_PATH,
			piArgs: ["--model", "provider/model", "hello"],
		},
		{
			configPath: TEST_LOCKED_SETTINGS_PATH,
			piArgs: ["--model", "provider/model", "hello"],
		},
	]);
});

test("runPiFencedWithRestartLoop uses persistent macOS temp unix socket overlay across restart", async () => {
	const buildInputs: Array<{ configPath?: string; piArgs: string[] }> = [];
	const lockInputs: Array<{
		launcherPreferencesPath?: string;
		includeDenyWrite?: boolean;
		enableMacosPasteboard?: boolean;
		allowUnixSockets?: string[];
	}> = [];
	let applyCalls = 0;

	const exitCode = await runPiFencedWithRestartLoop({
		argv: ["--", "--model", "provider/model", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: () => {},
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			readLauncherPreferences: () => ({ allowMacosPasteboard: false, allowMacosTempUnixSockets: true }),
			writeLauncherPreferences: () => {},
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
			validateFenceConfig: () => {},
			buildLaunchSpec: (input) => {
				buildInputs.push({ configPath: input.configPath, piArgs: input.piArgs });
				return { command: "fence", args: [], env: {} };
			},
			runLaunchSpec: () => ({ exitCode: 0 }),
			runPiFencedApply: async (): Promise<ApplyOutcome> => {
				applyCalls += 1;
				if (applyCalls === 1) {
					return {
						type: "applied",
						requestId: "r1",
						message: "Applied request r1.",
					};
				}
				return {
					type: "no-request",
					message: "No pending apply requests.",
				};
			},
		},
	});

	assert.equal(exitCode, 0);
	assert.deepEqual(lockInputs, [
		{
			launcherPreferencesPath: "/Users/test/.pi/agent/pi-fenced/preferences.json",
			includeDenyWrite: true,
			enableMacosPasteboard: false,
			allowUnixSockets: ["/var/folders/test/T"],
		},
	]);
	assert.deepEqual(buildInputs, [
		{
			configPath: TEST_LOCKED_SETTINGS_PATH,
			piArgs: ["--model", "provider/model", "hello"],
		},
		{
			configPath: TEST_LOCKED_SETTINGS_PATH,
			piArgs: ["--model", "provider/model", "hello"],
		},
	]);
});

test("runPiFencedWithRestartLoop keeps --no-session runs ephemeral across restart", async () => {
	const buildInputs: Array<{ piArgs: string[] }> = [];
	let applyCalls = 0;

	const exitCode = await runPiFencedWithRestartLoop({
		argv: ["--", "--no-session", "--model", "provider/model", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: () => {},
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			prepareMacosFenceTmpDir: () => ({
				path: "/tmp/fence",
				created: false,
				permissionsAdjusted: false,
			}),
			writeLockedSettingsFile: () => ({
				settingsPath: TEST_LOCKED_SETTINGS_PATH,
				protectedWritePaths: [],
			}),
			validateFenceConfig: () => {},
			createActiveLaunchStatePath: () =>
				createTestActiveLaunchStatePath("launcher-test-no-session"),
			readActiveLaunchSessionPath: () => TEST_CURRENT_SESSION_PATH,
			buildLaunchSpec: (input) => {
				buildInputs.push({ piArgs: input.piArgs });
				return { command: "fence", args: [], env: {} };
			},
			runLaunchSpec: () => ({ exitCode: 0 }),
			runPiFencedApply: async (): Promise<ApplyOutcome> => {
				applyCalls += 1;
				if (applyCalls === 1) {
					return {
						type: "rejected",
						requestId: "r1",
						message: "Request was rejected.",
					};
				}
				return {
					type: "no-request",
					message: "No pending apply requests.",
				};
			},
		},
	});

	assert.equal(exitCode, 0);
	assert.deepEqual(buildInputs, [
		{ piArgs: ["--no-session", "--model", "provider/model", "hello"] },
		{ piArgs: ["--no-session", "--model", "provider/model", "hello"] },
	]);
});

test("runPiFencedWithRestartLoop continues after malformed request outcome", async () => {
	const warnings: string[] = [];
	const applyOutcomes: ApplyOutcome[] = [
		{
			type: "invalid-request",
			requestId: "broken",
			message: "Invalid request file /tmp/pi-fenced/control/request-broken.json: bad JSON",
		},
		{
			type: "no-request",
			message: "No pending apply requests.",
		},
	];

	let launchCalls = 0;
	let applyCalls = 0;

	const exitCode = await runPiFencedWithRestartLoop({
		argv: ["--", "hello"],
		env: { PATH: "/bin" },
		dependencies: {
			warn: (message) => warnings.push(message),
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
			prepareMacosFenceTmpDir: () => ({
				path: "/tmp/fence",
				created: false,
				permissionsAdjusted: false,
			}),
			writeLockedSettingsFile: () => ({
				settingsPath: TEST_LOCKED_SETTINGS_PATH,
				protectedWritePaths: [],
			}),
			validateFenceConfig: () => {},
			buildLaunchSpec: () => ({ command: "fence", args: [], env: {} }),
			runLaunchSpec: () => {
				launchCalls += 1;
				return { exitCode: launchCalls === 1 ? 1 : 0 };
			},
			runPiFencedApply: async (): Promise<ApplyOutcome> => {
				const outcome = applyOutcomes[applyCalls] ?? {
					type: "no-request",
					message: "No pending apply requests.",
				};
				applyCalls += 1;
				return outcome;
			},
		},
	});

	assert.equal(exitCode, 0);
	assert.equal(launchCalls, 2);
	assert.equal(applyCalls, 2);
	assert.match(warnings.join("\n"), /apply outcome \[invalid-request\]/);
});

test("runPiFencedWithRestartLoop preserves launcher mode and PI args across restart", async () => {
	const warnings: string[] = [];
	const buildInputs: Array<{
		withoutFence: boolean;
		fenceMonitor: boolean;
		configPath?: string;
		piArgs: string[];
	}> = [];
	let validateCalls = 0;
	let applyCalls = 0;
	let launchCalls = 0;
	let lockCalls = 0;

	const exitCode = await runPiFencedWithRestartLoop({
		argv: [
			"--without-fence",
			"--allow-self-modify",
			"--fence-monitor",
			"--",
			"--model",
			"x/y",
			"hello",
		],
		env: { PATH: "/bin" },
		dependencies: {
			warn: (message) => warnings.push(message),
			resolveFenceExecutablePath: () => "/test/fence",
			resolveFencePaths: () => createGlobalPaths(),
			ensureBootstrapConfigs: () => {},
			resolveSelectedGlobalPreset: () => createResolvedPreset(),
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
			validateFenceConfig: () => {
				validateCalls += 1;
			},
			buildLaunchSpec: (input) => {
				buildInputs.push({
					withoutFence: input.withoutFence,
					fenceMonitor: input.fenceMonitor,
					configPath: input.configPath,
					piArgs: input.piArgs,
				});
				return { command: "pi", args: input.piArgs, env: {} };
			},
			runLaunchSpec: () => {
				launchCalls += 1;
				return { exitCode: 0 };
			},
			runPiFencedApply: async (): Promise<ApplyOutcome> => {
				applyCalls += 1;
				if (applyCalls === 1) {
					return {
						type: "conflict-cleanup",
						message: "Detected 2 pending requests. Dropped requests and linked proposals.",
					};
				}
				return {
					type: "no-request",
					message: "No pending apply requests.",
				};
			},
		},
	});

	assert.equal(exitCode, 0);
	assert.equal(launchCalls, 2);
	assert.equal(applyCalls, 2);
	assert.equal(validateCalls, 0);
	assert.equal(lockCalls, 0);
	assert.deepEqual(buildInputs, [
		{
			withoutFence: true,
			fenceMonitor: false,
			configPath: "/Users/test/.pi/agent/fence/presets/default-configuration.json",
			piArgs: ["--model", "x/y", "hello"],
		},
		{
			withoutFence: true,
			fenceMonitor: false,
			configPath: "/Users/test/.pi/agent/fence/presets/default-configuration.json",
			piArgs: ["--model", "x/y", "hello"],
		},
	]);
	assert.match(warnings[0], /--fence-monitor ignored in --without-fence mode/);
	assert.match(warnings.join("\n"), /SELF-MODIFY UNLOCKED/);
	assert.match(warnings.join("\n"), /apply outcome \[conflict-cleanup\]/);
});

function artifactLoopDependencies(root: string, starts: { count: number }, warnings: string[], refresh: { count: number }) {
	return {
		warn: (message: string) => warnings.push(message),
		resolveFenceExecutablePath: () => "/test/fence",
		resolveFencePaths: () => createGlobalPaths(),
		ensureBootstrapConfigs: () => {},
		resolveSelectedGlobalPreset: () => createResolvedPreset(),
		prepareMacosFenceTmpDir: () => ({ path: "/tmp/fence", created: false, permissionsAdjusted: false }),
		writeLockedSettingsFile: () => ({ settingsPath: join(root, "locked-settings.json"), protectedWritePaths: [] }),
		createActiveLaunchStatePath: () => join(root, "active-state.json"),
		validateFenceConfig: () => {},
		buildLaunchSpec: () => ({ command: "unused", args: [], env: {} }),
		runLaunchSpec: () => { starts.count++; assert.equal(starts.count, 1, "artifact failure must not restart Pi"); return { exitCode: 0 }; },
		readActiveLaunchSessionPath: () => { refresh.count++; return undefined; },
	};
}

test("ends the run after unsafe artifact access or failed cleanup", async (t) => {
	for (const problem of ["unsafe directory", "cleanup failure"]) {
		const root = createPiTempRoot("artifact-loop-"); t.after(() => rmSync(root, { recursive: true, force: true }));
		const paths = { controlDir: join(root, "control"), proposalsDir: join(root, "proposals"), backupsDir: join(root, "backups") };
		for (const path of Object.values(paths)) mkdirSync(path);
		const agentDir = join(root, "agent"); const target = join(agentDir, "fence", "presets", "fixture.json");
		mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, "{}\n");
		const proposal = join(paths.proposalsDir, "loop.json"); const request = join(paths.controlDir, "request-loop.json");
		writeFileSync(proposal, '{"network":{"allowedDomains":[]}}\n');
		writeFileSync(request, JSON.stringify({ version: 1, requestId: "loop", createdAt: "2026-04-22T00:00:00.000Z", scope: "global", targetPath: target, proposalPath: proposal, mutationType: "replace", baseSha256: createHash("sha256").update("{}\n").digest("hex"), requestedBy: "pi-fenced-extension", summary: "loop test" }));
		if (problem === "unsafe directory") { renameSync(paths.controlDir, `${paths.controlDir}.original`); symlinkSync(paths.proposalsDir, paths.controlDir); }
		const operations = controlledArtifactWorker(root, `fileOps.unlinkSync = () => { throw new Error('forced cleanup failure'); };`);
		const starts = { count: 0 }; const refresh = { count: 0 }; const warnings: string[] = [];
		const code = await runPiFencedWithRestartLoop({ argv: ["--", "--no-session"], env: { PATH: "/bin" }, dependencies: {
			...artifactLoopDependencies(root, starts, warnings, refresh),
			runPiFencedApply: ({ env }) => runPiFencedApply({ paths, env: { ...env, PI_CODING_AGENT_DIR: agentDir }, dependencies: {
				openArtifacts: (p) => ApplyArtifacts.open(p, operations), validateProposalContent: () => {}, validateFenceConfig: () => {}, promptDecision: async () => "apply", print: () => {}, warn: () => {},
			} }),
		} });
		assert.equal(code, 1); assert.equal(starts.count, 1); assert.equal(refresh.count, 0);
		assert.match(warnings.join("\n"), /apply outcome \[artifact-failed\]/);
		if (problem === "cleanup failure") {
			assert.equal(readFileSync(target, "utf8"), '{"network":{"allowedDomains":[]}}\n');
			assert.equal(existsSync(request), true); assert.equal(existsSync(proposal), true);
			assert.equal(readFileSync(join(paths.backupsDir, "loop", "target.before.json"), "utf8"), "{}\n");
		}
	}
});

test("does not retry an artifact failure outcome", async (t) => {
	const root = createPiTempRoot("artifact-loop-injected-"); t.after(() => rmSync(root, { recursive: true, force: true }));
	const starts = { count: 0 }; const refresh = { count: 0 }; const warnings: string[] = [];
	let applies = 0;
	const code = await runPiFencedWithRestartLoop({ argv: ["--", "--no-session"], env: { PATH: "/bin" }, dependencies: {
		...artifactLoopDependencies(root, starts, warnings, refresh),
		runPiFencedApply: async () => { applies++; return { type: "artifact-failed", message: "unsafe artifact access" }; },
	} });
	assert.equal(code, 1); assert.equal(starts.count, 1); assert.equal(applies, 1); assert.equal(refresh.count, 0);
	assert.match(warnings.join("\n"), /unsafe artifact access/);
});
