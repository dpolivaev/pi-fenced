import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveFenceExecutablePath } from "../launcher/fence-executable.ts";
import { resolveFencePaths } from "../launcher/path-resolution.ts";
import { runPiFenced, type RunPiFencedInput } from "../launcher/pi-fenced.ts";
import { writeLockedSettingsFile } from "../launcher/self-protection.ts";
import { writeExecutableScript } from "./fence-executable-fixture.ts";
import { createPiTempRoot } from "./tmp-paths.ts";

function fileHash(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function createProtectionFixture(t: TestContext) {
	if (process.env.FENCE_SANDBOX === "1") {
		t.skip("requires starting Fence outside an existing Fence sandbox");
		return;
	}
	if (process.platform !== "darwin" && process.platform !== "linux") {
		t.skip("Fence requires macOS or Linux");
		return;
	}

	const source = resolveFenceExecutablePath();
	const root = realpathSync(createPiTempRoot("fence-protection-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const binDir = join(root, "bin");
	const executable = join(binDir, "fence");
	const reportPath = join(root, "report.json");
	const replacementPath = join(root, "replacement");
	mkdirSync(binDir);
	copyFileSync(source, executable);
	const originalHash = fileHash(executable);

	// This disposable Pi substitute attempts an atomic replacement, not an
	// in-place write that could fail with ETXTBSY merely because Fence is running.
	writeExecutableScript(join(binDir, "pi"), `
const { renameSync, writeFileSync } = require("node:fs");
const selected = process.env.PI_FENCED_FENCE_BIN;
writeFileSync(${JSON.stringify(replacementPath)}, "replacement executable\\n");
const report = { selected, fenced: process.env.FENCE_SANDBOX === "1", replaced: false };
try {
	renameSync(${JSON.stringify(replacementPath)}, selected);
	report.replaced = true;
} catch (error) {
	report.code = error.code;
}
writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify(report));
`);

	const homeDir = join(root, "home");
	const env = {
		...process.env,
		HOME: homeDir,
		PI_CODING_AGENT_DIR: join(root, "agent"),
		PI_FENCED_FENCE_BIN: executable,
		PATH: [binDir, dirname(process.execPath), process.env.PATH ?? "/usr/bin:/bin"].join(delimiter),
	};
	const paths = resolveFencePaths({ env, homeDir });
	mkdirSync(dirname(paths.defaultPresetPath), { recursive: true });
	writeFileSync(paths.defaultPresetPath, JSON.stringify({
		filesystem: { allowWrite: [root] },
		network: { allowedDomains: [] },
	}));
	const input: RunPiFencedInput = {
		argv: [],
		env,
		dependencies: {
			warn: () => {},
			resolveFencePaths: () => paths,
			createActiveLaunchStatePath: () => join(root, "state.json"),
			writeLockedSettingsFile: (settings) => writeLockedSettingsFile({ ...settings, runtimeRoot: root }),
			runLaunchSpec: (spec) => {
				const result = spawnSync(spec.command, spec.args, {
					env: spec.env, cwd: root, encoding: "utf8", timeout: 20000,
				});
				assert.equal(result.error, undefined);
				assert.equal(result.status, 0, `Fence failed: ${result.stderr}\n${result.stdout}`);
				return { exitCode: result.status };
			},
		},
	};
	return { input, executable, reportPath, originalHash };
}

test("locked mode blocks replacement of its Fence executable", (t) => {
	const fixture = createProtectionFixture(t);
	if (!fixture) return;

	assert.equal(runPiFenced(fixture.input), 0);

	const report = JSON.parse(readFileSync(fixture.reportPath, "utf8"));
	assert.equal(report.fenced, true);
	assert.equal(report.selected, fixture.executable);
	assert.equal(report.replaced, false);
	assert.ok(["EPERM", "EACCES", "EBUSY", "EROFS"].includes(report.code), JSON.stringify(report));
	assert.equal(fileHash(fixture.executable), fixture.originalHash);
});

test("unlock mode permits replacement of its disposable Fence executable", (t) => {
	const fixture = createProtectionFixture(t);
	if (!fixture) return;

	assert.equal(runPiFenced({ ...fixture.input, argv: ["--allow-self-modify"] }), 0);

	const report = JSON.parse(readFileSync(fixture.reportPath, "utf8"));
	assert.equal(report.fenced, true);
	assert.equal(report.selected, fixture.executable);
	assert.equal(report.replaced, true, JSON.stringify(report));
	assert.equal(readFileSync(fixture.executable, "utf8"), "replacement executable\n");
});
