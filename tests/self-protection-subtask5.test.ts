import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createPiTempRoot, piTmpPath } from "./tmp-paths.ts";
import {
	buildLockedSettingsContent,
	computeProtectedWritePaths,
	MACOS_PASTEBOARD_MACH_LOOKUPS,
	pruneStaleLockedSettingsFiles,
	writeLockedSettingsFile,
} from "../launcher/self-protection.ts";

function executableProtectionInput(t: TestContext) {
	const runtimeRoot = createPiTempRoot("fence-protection-settings-");
	t.after(() => rmSync(runtimeRoot, { recursive: true, force: true }));
	return {
		activePresetPath: "/agent/fence/presets/default.json",
		projectRoot: "/workspace/pi-fenced",
		fenceExecutablePath: "/workspace/fence/fence",
		runtimeRoot,
		runId: "test",
		fencePaths: {
			fenceDirectoryPath: "/agent/fence",
			fenceBaseConfigPath: "/config/fence/fence.json",
		},
	};
}

test("locked settings protect the resolved Fence executable", (t) => {
	const input = executableProtectionInput(t);
	let content = "";
	const result = writeLockedSettingsFile(input, {
		mkdirSync: () => {},
		writeFileSync: (_path, text) => { content = text; },
	});

	assert.deepEqual(JSON.parse(content).filesystem.denyWrite, [
		"/workspace/pi-fenced", "/agent/fence", "/config/fence/fence.json", "/config/fence",
		"/workspace/fence/fence",
	]);
	assert.ok(result.protectedWritePaths.includes(input.fenceExecutablePath));
	assert.ok(!result.protectedWritePaths.includes("/workspace/fence"));
});

test("unlocked settings omit executable write protection", (t) => {
	let content = "";
	const result = writeLockedSettingsFile({
		...executableProtectionInput(t),
		fenceExecutablePath: "/workspace/build[local]/fence",
		includeDenyWrite: false,
		enableMacosPasteboard: true,
	}, {
		mkdirSync: () => {},
		writeFileSync: (_path, text) => { content = text; },
	});

	assert.deepEqual(result.protectedWritePaths, []);
	assert.equal(JSON.parse(content).filesystem, undefined);
	assert.deepEqual(JSON.parse(content).macos.mach.lookup, MACOS_PASTEBOARD_MACH_LOOKUPS);
});

test("locked settings reject executable paths containing glob characters", (t) => {
	for (const character of ["*", "?", "[", "]"]) {
		assert.throws(() => writeLockedSettingsFile({
			...executableProtectionInput(t),
			fenceExecutablePath: `/workspace/build${character}/fence`,
		}, {
			mkdirSync: () => assert.fail("must fail before creating directories"),
			writeFileSync: () => assert.fail("must not write an unsafe policy"),
		}), /Cannot protect.*glob characters/);
	}
});

test("computeProtectedWritePaths normalizes and protects full package + fence directory", () => {
	const paths = computeProtectedWritePaths({
		activePresetPath: "/Users/test/.pi/agent/fence/presets/default-configuration.json",
		projectRoot: "/workspace/pi-fenced/.",
		launcherPreferencesPath: "/Users/test/.pi/agent/pi-fenced/preferences.json",
		fencePaths: {
			fenceDirectoryPath: "/Users/test/.pi/agent/fence/.",
			fenceBaseConfigPath: "/Users/test/.config/fence/fence.json",
		},
	});

	assert.deepEqual(paths, [
		"/workspace/pi-fenced",
		"/Users/test/.pi/agent/fence",
		"/Users/test/.config/fence/fence.json",
		"/Users/test/.config/fence",
		"/Users/test/.pi/agent/pi-fenced/preferences.json",
		"/Users/test/.pi/agent/pi-fenced",
	]);
});

test("buildLockedSettingsContent produces valid JSON with extends and denyWrite", () => {
	const content = buildLockedSettingsContent(
		"/Users/test/.pi/agent/fence/presets/default-configuration.json",
		["/workspace/pi-fenced"],
		{
			enableMacosPasteboard: true,
			allowUnixSockets: ["/var/folders/test/T"],
		},
	);

	const parsed = JSON.parse(content) as {
		extends: string;
		network: { allowUnixSockets: string[] };
		filesystem: { denyWrite: string[] };
		macos: { mach: { lookup: readonly string[] } };
	};
	assert.equal(parsed.extends, "/Users/test/.pi/agent/fence/presets/default-configuration.json");
	assert.deepEqual(parsed.network.allowUnixSockets, ["/var/folders/test/T"]);
	assert.deepEqual(parsed.filesystem.denyWrite, ["/workspace/pi-fenced"]);
	assert.deepEqual(parsed.macos.mach.lookup, MACOS_PASTEBOARD_MACH_LOOKUPS);
	assert.equal(content.endsWith("\n"), true);
});

test("writeLockedSettingsFile writes per-run launcher-locked settings file", () => {
	const writes: Array<{ path: string; content: string }> = [];
	const mkdirs: string[] = [];

	const runtimeRoot = piTmpPath("runtime-root");
	const result = writeLockedSettingsFile(
		{
			runtimeRoot,
			runId: "pid-1234",
			activePresetPath: "/Users/test/.pi/agent/fence/presets/default-configuration.json",
			projectRoot: "/workspace/pi-fenced",
			launcherPreferencesPath: "/Users/test/.pi/agent/pi-fenced/preferences.json",
			enableMacosPasteboard: true,
			allowUnixSockets: ["/var/folders/test/T"],
			fencePaths: {
				fenceDirectoryPath: "/Users/test/.pi/agent/fence",
				fenceBaseConfigPath: "/Users/test/.config/fence/fence.json",
			},
		},
		{
			mkdirSync: (pathValue) => mkdirs.push(pathValue),
			writeFileSync: (pathValue, content) => writes.push({ path: pathValue, content }),
		},
	);

	const expectedSettingsPath = join(
		runtimeRoot,
		"runtime",
		"launcher-locked-settings.pid-1234.json",
	);
	assert.equal(result.settingsPath, expectedSettingsPath);
	assert.equal(mkdirs.length, 1);
	assert.equal(mkdirs[0], join(runtimeRoot, "runtime"));
	assert.equal(writes.length, 1);
	assert.equal(writes[0].path, expectedSettingsPath);

	const parsed = JSON.parse(writes[0].content) as {
		extends: string;
		network: { allowUnixSockets: string[] };
		filesystem: { denyWrite: string[] };
		macos: { mach: { lookup: readonly string[] } };
	};
	assert.equal(parsed.extends, "/Users/test/.pi/agent/fence/presets/default-configuration.json");
	assert.deepEqual(parsed.network.allowUnixSockets, ["/var/folders/test/T"]);
	assert.deepEqual(parsed.filesystem.denyWrite, [
		"/workspace/pi-fenced",
		"/Users/test/.pi/agent/fence",
		"/Users/test/.config/fence/fence.json",
		"/Users/test/.config/fence",
		"/Users/test/.pi/agent/pi-fenced/preferences.json",
		"/Users/test/.pi/agent/pi-fenced",
	]);
	assert.deepEqual(parsed.macos.mach.lookup, MACOS_PASTEBOARD_MACH_LOOKUPS);
});

test("pruneStaleLockedSettingsFiles removes stale dead-run files only", () => {
	const runtimeRoot = createPiTempRoot("pi-fenced-lock-cleanup-");
	const runtimeDir = join(runtimeRoot, "runtime");
	mkdirSync(runtimeDir, { recursive: true });

	const nowMs = Date.now();
	const staleTimestamp = new Date(nowMs - 2 * 24 * 60 * 60 * 1000);

	const staleDeadFile = join(runtimeDir, "launcher-locked-settings.999999.olddead.json");
	const staleLiveFile = join(runtimeDir, `launcher-locked-settings.${process.pid}.oldlive.json`);
	const freshDeadFile = join(runtimeDir, "launcher-locked-settings.999999.fresh.json");
	const unrelatedFile = join(runtimeDir, "unrelated.json");

	writeFileSync(staleDeadFile, "{}\n", "utf-8");
	writeFileSync(staleLiveFile, "{}\n", "utf-8");
	writeFileSync(freshDeadFile, "{}\n", "utf-8");
	writeFileSync(unrelatedFile, "{}\n", "utf-8");

	utimesSync(staleDeadFile, staleTimestamp, staleTimestamp);
	utimesSync(staleLiveFile, staleTimestamp, staleTimestamp);

	try {
		const removed = pruneStaleLockedSettingsFiles({
			runtimeRoot,
			nowMs,
			maxAgeMs: 60 * 60 * 1000,
		});

		assert.deepEqual(removed, [staleDeadFile]);
		assert.equal(existsSync(staleDeadFile), false);
		assert.equal(existsSync(staleLiveFile), true);
		assert.equal(existsSync(freshDeadFile), true);
		assert.equal(existsSync(unrelatedFile), true);
	} finally {
		rmSync(runtimeRoot, { recursive: true, force: true });
	}
});
