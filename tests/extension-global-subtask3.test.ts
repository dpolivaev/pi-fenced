import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { createPiTempRoot, piTmpPath, sharedRuntimePath } from "./tmp-paths.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	buildGlobalRequestEnvelope,
	composeInvalidConfigureFenceFeedback,
	composeShowFenceConfigOutput,
	isLauncherManagedRuntime,
	registerPiFencedExtension,
	resolveGlobalConfigTargetPath,
	writeRequestArtifacts,
} from "../index.ts";
import { PI_FENCED_ACTIVE_LAUNCH_STATE_PATH_ENV, initializeActiveLaunchState } from "../launcher/active-launch-state.ts";

const TEST_AGENT_DIR = piTmpPath("agent");
const TEST_AGENT_UNDER_TEST_DIR = piTmpPath("agent-under-test");
const TEST_TRAVEL_PRESET_PATH = join(TEST_AGENT_DIR, "fence", "presets", "travel.json");
const TEST_DEFAULT_PRESET_PATH = join(
	TEST_AGENT_DIR,
	"fence",
	"presets",
	"default-configuration.json",
);
const TEST_UNDER_TEST_DEFAULT_PRESET_PATH = join(
	TEST_AGENT_UNDER_TEST_DIR,
	"fence",
	"presets",
	"default-configuration.json",
);
const TEST_CURRENT_SESSION_PATH = piTmpPath("sessions", "current.jsonl");
const TEST_OLD_SESSION_PATH = piTmpPath("sessions", "old.jsonl");

interface RegisteredCommand {
	description?: string;
	handler: (args: string, ctx: any) => Promise<void>;
}

interface FakeApiHarness {
	api: ExtensionAPI;
	commands: Map<string, RegisteredCommand>;
	sessionStartHandlers: Array<(event: unknown, ctx: unknown) => Promise<void> | void>;
	execCalls: Array<{ command: string; args: string[] }>;
}

function createFakeApiHarness(options?: {
	execResult?: { stdout: string; stderr: string; code: number; killed: boolean };
}): FakeApiHarness {
	const commands = new Map<string, RegisteredCommand>();
	const sessionStartHandlers: Array<(event: unknown, ctx: unknown) => Promise<void> | void> = [];
	const execCalls: Array<{ command: string; args: string[] }> = [];

	const execResult =
		options?.execResult ??
		({ stdout: "", stderr: "", code: 0, killed: false } as {
			stdout: string;
			stderr: string;
			code: number;
			killed: boolean;
		});

	const api = {
		registerCommand: (name: string, command: RegisteredCommand) => {
			commands.set(name, command);
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
			if (event === "session_start") {
				sessionStartHandlers.push(handler);
			}
		},
		exec: async (command: string, args: string[]) => {
			execCalls.push({ command, args });
			return execResult;
		},
	} as unknown as ExtensionAPI;

	return {
		api,
		commands,
		sessionStartHandlers,
		execCalls,
	};
}

test("isLauncherManagedRuntime returns true only when PI_FENCED_LAUNCHER=1", () => {
	assert.equal(isLauncherManagedRuntime({ PI_FENCED_LAUNCHER: "1" }), true);
	assert.equal(isLauncherManagedRuntime({ PI_FENCED_LAUNCHER: "0" }), false);
	assert.equal(isLauncherManagedRuntime({}), false);
});

test("registerPiFencedExtension unmanaged mode warns and shuts down", async () => {
	const harness = createFakeApiHarness();
	registerPiFencedExtension(harness.api, { PI_FENCED_LAUNCHER: "0" });

	assert.equal(harness.commands.size, 0);
	assert.equal(harness.sessionStartHandlers.length, 1);

	const notifications: Array<{ message: string; type: string | undefined }> = [];
	let shutdownCalls = 0;
	await harness.sessionStartHandlers[0](
		{ type: "session_start", reason: "startup" },
		{
			ui: {
				notify: (message: string, type?: string) => notifications.push({ message, type }),
			},
			shutdown: () => {
				shutdownCalls += 1;
			},
		},
	);

	assert.equal(shutdownCalls, 1);
	assert.equal(notifications.length, 1);
	assert.match(notifications[0].message, /launcher-managed runtime/);
	assert.equal(notifications[0].type, "warning");
});

test("registerPiFencedExtension managed mode registers commands", async () => {
	const harness = createFakeApiHarness();
	registerPiFencedExtension(harness.api, {
		PI_FENCED_LAUNCHER: "1",
		FENCE_SANDBOX: "1",
	});

	assert.equal(harness.commands.has("configure-fence"), true);
	assert.equal(harness.commands.has("show-fence-config"), true);
	assert.equal(harness.sessionStartHandlers.length, 1);

	const statuses: Array<{ key: string; text: string | undefined }> = [];
	await harness.sessionStartHandlers[0](
		{ type: "session_start", reason: "startup" },
		{
			ui: {
				setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
			},
		},
	);

	assert.deepEqual(statuses, [{ key: "pi-fenced", text: "🔒 fence" }]);
});

test("registerPiFencedExtension shows fenced non-default preset in status", async () => {
	const runtimeRoot = createPiTempRoot("pi-fenced-status-preset-");
	const statePath = join(runtimeRoot, "runtime", "active-launch.test.json");
	mkdirSync(dirname(statePath), { recursive: true });

	try {
		writeFileSync(
			statePath,
			JSON.stringify({
				activeGlobalPresetPath: TEST_TRAVEL_PRESET_PATH,
				updatedAt: "2026-05-14T00:00:00.000Z",
			}),
			"utf-8",
		);

		const harness = createFakeApiHarness();
		registerPiFencedExtension(harness.api, {
			PI_FENCED_LAUNCHER: "1",
			FENCE_SANDBOX: "1",
			[PI_FENCED_ACTIVE_LAUNCH_STATE_PATH_ENV]: statePath,
		});

		const statuses: Array<{ key: string; text: string | undefined }> = [];
		await harness.sessionStartHandlers[0](
			{ type: "session_start", reason: "startup" },
			{
				ui: {
					setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
				},
			},
		);

		assert.deepEqual(statuses, [{ key: "pi-fenced", text: "🔒 fence travel" }]);
	} finally {
		rmSync(runtimeRoot, { recursive: true, force: true });
	}
});

test("registerPiFencedExtension shows yolo status when fence is disabled", async () => {
	const runtimeRoot = createPiTempRoot("pi-fenced-status-yolo-");
	const statePath = join(runtimeRoot, "runtime", "active-launch.test.json");
	mkdirSync(dirname(statePath), { recursive: true });
	writeFileSync(
		statePath,
		JSON.stringify({
			activeGlobalPresetPath: TEST_TRAVEL_PRESET_PATH,
			updatedAt: "2026-05-14T00:00:00.000Z",
		}),
		"utf-8",
	);

	const harness = createFakeApiHarness();
	registerPiFencedExtension(harness.api, {
		PI_FENCED_LAUNCHER: "1",
		[PI_FENCED_ACTIVE_LAUNCH_STATE_PATH_ENV]: statePath,
	});

	assert.equal(harness.sessionStartHandlers.length, 1);

	const statuses: Array<{ key: string; text: string | undefined }> = [];
	await harness.sessionStartHandlers[0](
		{ type: "session_start", reason: "startup" },
		{
			ui: {
				setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
			},
		},
	);

	assert.deepEqual(statuses, [{ key: "pi-fenced", text: "yolo" }]);
	rmSync(runtimeRoot, { recursive: true, force: true });
});

test("session_start tracks active session file while preserving active preset path", async () => {
	const runtimeRoot = createPiTempRoot("pi-fenced-session-state-");
	const statePath = join(runtimeRoot, "runtime", "active-launch.test.json");

	try {
		mkdirSync(dirname(statePath), { recursive: true });
		writeFileSync(
			statePath,
			JSON.stringify({
				activeGlobalPresetPath: TEST_DEFAULT_PRESET_PATH,
				updatedAt: "2026-04-26T00:00:00.000Z",
			}),
			"utf-8",
		);

		const harness = createFakeApiHarness();
		registerPiFencedExtension(harness.api, {
			PI_FENCED_LAUNCHER: "1",
			[PI_FENCED_ACTIVE_LAUNCH_STATE_PATH_ENV]: statePath,
		});

		assert.equal(harness.sessionStartHandlers.length, 1);

		await harness.sessionStartHandlers[0](
			{ type: "session_start", reason: "startup" },
			{
				sessionManager: {
					getSessionFile: () => TEST_CURRENT_SESSION_PATH,
				},
				ui: {
					setStatus: () => {},
					notify: () => {},
				},
			},
		);

		assert.equal(existsSync(statePath), true);
		const tracked = JSON.parse(readFileSync(statePath, "utf-8"));
		assert.equal(tracked.sessionFile, TEST_CURRENT_SESSION_PATH);
		assert.equal(tracked.activeGlobalPresetPath, TEST_DEFAULT_PRESET_PATH);

		writeFileSync(
			statePath,
			JSON.stringify({
				sessionFile: TEST_OLD_SESSION_PATH,
				activeGlobalPresetPath: TEST_DEFAULT_PRESET_PATH,
				updatedAt: "2026-04-26T00:00:00.000Z",
			}),
			"utf-8",
		);

		await harness.sessionStartHandlers[0](
			{ type: "session_start", reason: "startup" },
			{
				sessionManager: {
					getSessionFile: () => undefined,
				},
				ui: {
					setStatus: () => {},
					notify: () => {},
				},
			},
		);

		assert.equal(existsSync(statePath), true);
		const cleared = JSON.parse(readFileSync(statePath, "utf-8"));
		assert.equal(cleared.sessionFile, undefined);
		assert.equal(cleared.activeGlobalPresetPath, TEST_DEFAULT_PRESET_PATH);
	} finally {
		rmSync(runtimeRoot, { recursive: true, force: true });
	}
});

test("resolveGlobalConfigTargetPath reads active preset path from launcher state", () => {
	const runtimeRoot = createPiTempRoot("pi-fenced-active-target-");
	const statePath = join(runtimeRoot, "runtime", "active-launch.test.json");
	mkdirSync(dirname(statePath), { recursive: true });

	try {
		writeFileSync(
			statePath,
			JSON.stringify({
				activeGlobalPresetPath: TEST_DEFAULT_PRESET_PATH,
				updatedAt: "2026-05-14T00:00:00.000Z",
			}),
			"utf-8",
		);

		assert.equal(
			resolveGlobalConfigTargetPath({
				[PI_FENCED_ACTIVE_LAUNCH_STATE_PATH_ENV]: statePath,
			}),
			TEST_DEFAULT_PRESET_PATH,
		);
	} finally {
		rmSync(runtimeRoot, { recursive: true, force: true });
	}
});

test("configure-fence command requires inline request text", async () => {
	const harness = createFakeApiHarness();
	registerPiFencedExtension(harness.api, {
		PI_FENCED_LAUNCHER: "1",
		PI_CODING_AGENT_DIR: TEST_AGENT_UNDER_TEST_DIR,
	});

	const command = harness.commands.get("configure-fence");
	assert.ok(command, "configure-fence command should be registered");

	let inputCalls = 0;
	const notifications: Array<{ message: string; type: string | undefined }> = [];
	const editorTextValues: string[] = [];
	await command!.handler("", {
		ui: {
			input: async () => {
				inputCalls += 1;
				return "allow localhost";
			},
			notify: (message: string, type?: string) => notifications.push({ message, type }),
			setEditorText: (text: string) => editorTextValues.push(text),
		},
	});

	assert.equal(inputCalls, 0);
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0].type, "info");
	assert.match(notifications[0].message, /Usage: \/configure-fence <change request>/);
	assert.deepEqual(editorTextValues, ["/configure-fence "]);
});

test("buildGlobalRequestEnvelope builds replace-only global request with base hash", () => {
	const existingContent = '{"network":{"allow":["localhost"]}}\n';
	const envelope = buildGlobalRequestEnvelope({
		requestId: "request-123",
		targetPath: TEST_DEFAULT_PRESET_PATH,
		proposalPath: sharedRuntimePath("proposals", "request-123.json"),
		existingContent,
		summary: "Allow localhost",
		createdAt: "2026-04-22T00:00:00.000Z",
	});

	const expectedBaseSha = createHash("sha256").update(existingContent, "utf8").digest("hex");
	assert.equal(envelope.version, 1);
	assert.equal(envelope.scope, "global");
	assert.equal(envelope.mutationType, "replace");
	assert.equal(envelope.requestedBy, "pi-fenced-extension");
	assert.equal(envelope.baseSha256, expectedBaseSha);
});

test("writeRequestArtifacts persists request/proposal pair", () => {
	const proposalPath = sharedRuntimePath("proposals", "req-1.json");
	const requestPath = sharedRuntimePath("control", "request-req-1.json");
	const requestEnvelope = buildGlobalRequestEnvelope({
		requestId: "req-1",
		targetPath: TEST_DEFAULT_PRESET_PATH,
		proposalPath,
		existingContent: "{}\n",
		summary: "Allow localhost",
		createdAt: "2026-04-22T00:00:00.000Z",
	});

	const fileContents = new Map<string, string>();
	const createdDirs: string[] = [];
	writeRequestArtifacts(
		{
			proposalPath,
			requestPath,
			proposalContent: '{"network":{"allow":["localhost"]}}\n',
			requestEnvelope,
		},
		{
			mkdirSync: (pathValue) => {
				createdDirs.push(pathValue);
			},
			writeFileSync: (pathValue, content) => {
				fileContents.set(pathValue, content);
			},
			existsSync: (pathValue) => fileContents.has(pathValue),
			unlinkSync: (pathValue) => {
				fileContents.delete(pathValue);
			},
		},
	);

	assert.deepEqual(createdDirs, [dirname(proposalPath), dirname(requestPath)]);
	assert.equal(
		fileContents.get(proposalPath),
		'{"network":{"allow":["localhost"]}}\n',
	);
	assert.equal(
		fileContents.get(requestPath),
		`${JSON.stringify(requestEnvelope, null, "  ")}\n`,
	);
});

test("writeRequestArtifacts cleans partial files when request write fails", () => {
	const proposalPath = sharedRuntimePath("proposals", "req-2.json");
	const requestPath = sharedRuntimePath("control", "request-req-2.json");
	const requestEnvelope = buildGlobalRequestEnvelope({
		requestId: "req-2",
		targetPath: TEST_DEFAULT_PRESET_PATH,
		proposalPath,
		existingContent: "{}\n",
		summary: "Deny github.com",
		createdAt: "2026-04-22T00:00:00.000Z",
	});

	const fileContents = new Map<string, string>();
	assert.throws(
		() =>
			writeRequestArtifacts(
				{
					proposalPath,
					requestPath,
					proposalContent: '{"network":{"deny":["github.com"]}}\n',
					requestEnvelope,
				},
				{
					mkdirSync: () => {},
					writeFileSync: (pathValue, content) => {
						fileContents.set(pathValue, content);
						if (pathValue === requestPath) {
							throw new Error("disk full");
						}
					},
					existsSync: (pathValue) => fileContents.has(pathValue),
					unlinkSync: (pathValue) => {
						fileContents.delete(pathValue);
					},
				},
			),
		/Failed to persist request\/proposal artifacts: disk full/,
	);

	assert.equal(fileContents.has(proposalPath), false);
	assert.equal(fileContents.has(requestPath), false);
});

test("composeShowFenceConfigOutput keeps stderr and stdout verbatim order", () => {
	const output = composeShowFenceConfigOutput("stderr-line\n", "{\"a\":1}\n");
	assert.equal(output, "stderr-line\n{\"a\":1}\n");
});

test("composeInvalidConfigureFenceFeedback explains non-actionable requests", () => {
	const message = composeInvalidConfigureFenceFeedback("Request is too vague.");
	assert.match(message, /not actionable/);
	assert.match(message, /Request is too vague\./);
	assert.match(message, /concrete Fence policy change/);
});

for (const { name, executable } of [
	{ name: "show-fence-config command executes fence and shows combined output", executable: undefined },
	{ name: "shows configuration using the selected Fence", executable: "/local build/fence" },
]) {
	test(name, async () => {
		const runtimeRoot = createPiTempRoot("pi-fenced-active-preset-");
		const statePath = join(runtimeRoot, "runtime", "active-launch.test.json");
		mkdirSync(dirname(statePath), { recursive: true });
		writeFileSync(
			statePath,
			JSON.stringify({
				activeGlobalPresetPath: TEST_UNDER_TEST_DEFAULT_PRESET_PATH,
				updatedAt: "2026-05-14T00:00:00.000Z",
			}),
			"utf-8",
		);

		try {
			const harness = createFakeApiHarness({
				execResult: {
					stderr: "chain: @base -> code\n",
					stdout: '{"network":{"allow":["localhost"]}}\n',
					code: 0,
					killed: false,
				},
			});

			registerPiFencedExtension(harness.api, {
				PI_FENCED_FENCE_BIN: executable,
				PI_FENCED_LAUNCHER: "1",
				[PI_FENCED_ACTIVE_LAUNCH_STATE_PATH_ENV]: statePath,
			});

			const command = harness.commands.get("show-fence-config");
			assert.ok(command, "show-fence-config command should be registered");

			const customRenders: string[][] = [];
			const notifications: Array<{ message: string; type: string | undefined }> = [];

			await command!.handler("", {
				cwd: "/workspace/project",
				signal: undefined,
				ui: {
					custom: async (factory: any) => {
						const component = await factory(
							{
								terminal: { rows: 18 },
								requestRender: () => {},
							},
							{
								fg: (_color: string, text: string) => text,
								bold: (text: string) => text,
							},
							{
								matches: () => false,
							},
							() => {},
						);
						customRenders.push(component.render(120));
						return undefined;
					},
					notify: (message: string, type?: string) => notifications.push({ message, type }),
				},
			});

			assert.deepEqual(harness.execCalls, [
				{
					command: executable ?? "fence",
					args: [
						"config",
						"show",
						"--settings",
						TEST_UNDER_TEST_DEFAULT_PRESET_PATH,
					],
				},
			]);
			assert.equal(customRenders.length, 1);
			assert.equal(customRenders[0][0], "/show-fence-config (read-only)");
			assert.match(customRenders[0][1], /READ-ONLY/);
			assert.ok(customRenders[0].includes("chain: @base -> code"));
			assert.ok(customRenders[0].includes('{"network":{"allow":["localhost"]}}'));
			assert.equal(notifications.length, 0);
		} finally {
			rmSync(runtimeRoot, { recursive: true, force: true });
		}
	});
}

test("rejects an invalid Fence override before showing configuration", async (t) => {
	const root = createPiTempRoot("fence-show-invalid-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "state.json");
	initializeActiveLaunchState(statePath, TEST_DEFAULT_PRESET_PATH);
	const harness = createFakeApiHarness();
	registerPiFencedExtension(harness.api, {
		PI_FENCED_LAUNCHER: "1",
		PI_FENCED_FENCE_BIN: "",
		[PI_FENCED_ACTIVE_LAUNCH_STATE_PATH_ENV]: statePath,
	});
	const notifications: string[] = [];

	await harness.commands.get("show-fence-config")!.handler("", {
		cwd: root,
		ui: {
			custom: () => assert.fail("must not show output from another Fence"),
			notify: (message: string) => notifications.push(message),
		},
	});

	assert.deepEqual(harness.execCalls, []);
	assert.equal(notifications.length, 1);
	assert.match(notifications[0], /show-fence-config failed:.*PI_FENCED_FENCE_BIN/);
});

test("show-fence-config truncates long rendered lines to terminal width", async () => {
	const runtimeRoot = createPiTempRoot("pi-fenced-active-preset-");
	const statePath = join(runtimeRoot, "runtime", "active-launch.test.json");
	mkdirSync(dirname(statePath), { recursive: true });
	writeFileSync(
		statePath,
		JSON.stringify({
			activeGlobalPresetPath: TEST_UNDER_TEST_DEFAULT_PRESET_PATH,
			updatedAt: "2026-05-14T00:00:00.000Z",
		}),
		"utf-8",
	);

	try {
		const harness = createFakeApiHarness({
			execResult: {
				stderr:
					"Error: failed to resolve extends: failed to load @base config \"/Users/Meetup/.config/fence/fence.json\": failed to read config file: open /Users/Meetup/.config/fence/fence.json: operation not permitted\n",
				stdout: "",
				code: 1,
				killed: false,
			},
		});

		registerPiFencedExtension(harness.api, {
			PI_FENCED_LAUNCHER: "1",
			[PI_FENCED_ACTIVE_LAUNCH_STATE_PATH_ENV]: statePath,
		});

		const command = harness.commands.get("show-fence-config");
		assert.ok(command, "show-fence-config command should be registered");

		let renderedLines: string[] | undefined;

		await command!.handler("", {
			cwd: "/workspace/project",
			signal: undefined,
			ui: {
				custom: async (factory: any) => {
					const component = await factory(
						{
							terminal: { rows: 18 },
							requestRender: () => {},
						},
						{
							fg: (_color: string, text: string) => text,
							bold: (text: string) => text,
						},
						{
							matches: () => false,
						},
						() => {},
					);
					renderedLines = component.render(80);
					return undefined;
				},
				notify: () => {},
			},
		});

		assert.ok(renderedLines);
		for (const line of renderedLines) {
			assert.ok(
				visibleWidth(line) <= 80,
				`rendered line exceeds width 80: ${visibleWidth(line)}`,
			);
		}
		assert.ok(renderedLines.some((line) => line.startsWith("Error: failed to resolve extends:")));
	} finally {
		rmSync(runtimeRoot, { recursive: true, force: true });
	}
});
