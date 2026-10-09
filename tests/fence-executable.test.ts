import assert from "node:assert/strict";
import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, relative } from "node:path";
import test from "node:test";
import { resolveFenceExecutablePath } from "../launcher/fence-executable.ts";
import { createPiTempRoot } from "./tmp-paths.ts";
import { writeExecutableScript } from "./fence-executable-fixture.ts";

test("resolves an absolute Fence override", (t) => {
	const root = createPiTempRoot("fence-selection-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const executable = join(root, "local build", "fence ; literal");
	const alias = join(root, "fence-link");
	writeExecutableScript(executable, "process.exit(0);");
	symlinkSync(executable, alias);

	for (const override of [executable, alias]) {
		const env = { PI_FENCED_FENCE_BIN: override, PATH: "/missing" };
		assert.equal(resolveFenceExecutablePath(env), realpathSync(executable));
		assert.equal(env.PI_FENCED_FENCE_BIN, override);
	}
});

test("uses PATH only when the override is unset", (t) => {
	const root = createPiTempRoot("fence-path-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const notExecutable = join(root, "not-executable", "fence");
	const directory = join(root, "directory", "fence");
	const first = join(root, "first", "fence");
	const second = join(root, "second", "fence");
	mkdirSync(join(root, "not-executable"));
	writeFileSync(notExecutable, "not executable", { mode: 0o644 });
	mkdirSync(directory, { recursive: true });
	writeExecutableScript(first, "process.exit(0);");
	writeExecutableScript(second, "process.exit(0);");
	const PATH = ["not-executable", "directory", "first", "second"]
		.map((name) => relative(process.cwd(), join(root, name))).join(delimiter);

	assert.equal(resolveFenceExecutablePath({ PATH }), realpathSync(first));
	assert.equal(
		resolveFenceExecutablePath({ PATH, PI_FENCED_FENCE_BIN: second }),
		realpathSync(second),
	);
	assert.throws(() => resolveFenceExecutablePath({ PATH: join(root, "missing") }), /Cannot find.*fence on PATH/);
});

test("resolves symlinks before parent-directory traversal", (t) => {
	const root = createPiTempRoot("fence-path-traversal-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const executable = join(root, "nested", "bin", "fence");
	const otherExecutable = join(root, "bin", "fence");
	writeExecutableScript(executable, "process.exit(0);");
	writeExecutableScript(otherExecutable, "process.exit(0);");
	mkdirSync(join(root, "nested", "child"));
	const alias = join(root, "link");
	symlinkSync(join(root, "nested", "child"), alias);
	const directory = `${alias}/../bin`;

	assert.equal(resolveFenceExecutablePath({ PATH: directory }), realpathSync(executable));
	assert.equal(resolveFenceExecutablePath({ PI_FENCED_FENCE_BIN: `${directory}/fence` }), realpathSync(executable));
});

test("rejects invalid overrides without fallback", (t) => {
	const root = createPiTempRoot("fence-invalid-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fallback = join(root, "fence");
	const nonExecutable = join(root, "non-executable");
	const brokenLink = join(root, "broken-link");
	writeExecutableScript(fallback, "process.exit(0);");
	writeExecutableScript(nonExecutable, "process.exit(0);");
	chmodSync(nonExecutable, 0o644);
	symlinkSync(join(root, "missing"), brokenLink);

	for (const override of ["", "fence", "./fence", "~/fence", join(root, "missing"), root,
		nonExecutable, brokenLink, `${fallback} --debug`, `${fallback}\0`]) {
		assert.throws(
			() => resolveFenceExecutablePath({ PATH: root, PI_FENCED_FENCE_BIN: override }),
			/PI_FENCED_FENCE_BIN/,
			`override ${JSON.stringify(override)} must not fall back to ${fallback}`,
		);
	}
});
