import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateFenceConfigContent } from "../launcher/config-guard.ts";
import { getFenceExecutableCommand } from "../launcher/fence-executable.ts";
import { writeExecutableScript, writeRecordingFence } from "./fence-executable-fixture.ts";
import { createPiTempRoot } from "./tmp-paths.ts";

function fixture(t: test.TestContext) {
	const root = createPiTempRoot("fence-content-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const log = join(root, "calls.jsonl");
	const executable = join(root, "recording-fence");
	writeRecordingFence(executable, log);
	const env = { ...process.env, PI_FENCED_FENCE_BIN: executable, HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config") };
	function calls() { return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)); }
	return { root, log, executable, env, calls };
}

test("passes captured proposal content to Fence through stdin", (t) => {
	const { root, env, calls } = fixture(t);
	const proposal = join(root, "proposal.json");
	const external = join(root, "external.json");
	const content = '{"network":{"allowedDomains":["captured.invalid"]}}\n';
	writeFileSync(proposal, content);
	const captured = readFileSync(proposal, "utf8");
	writeFileSync(external, '{"network":{"allowedDomains":["wrong.invalid"]}}\n');
	unlinkSync(proposal); symlinkSync(external, proposal);
	validateFenceConfigContent(captured, proposal, env);
	assert.deepEqual(calls()[0].args, ["config", "show", "--settings", "/dev/stdin"]);
	assert.equal(calls()[0].stdin, captured);
	assert.equal(readFileSync(external, "utf8"), '{"network":{"allowedDomains":["wrong.invalid"]}}\n');
});

test("preserves configuration inheritance in the validation copy", (t) => {
	const { root, env, calls } = fixture(t);
	const source = join(root, "proposal.json");
	for (const reference of ["@base", "code", "/absolute/base.json", "./base.json", "../base.json", ".base.json", "base\\name.json"]) {
		const content = JSON.stringify({ extends: reference });
		writeFileSync(source, content);
		validateFenceConfigContent(content, source, env);
		const sent = JSON.parse(calls().at(-1).stdin);
		const relative = reference.startsWith(".") || reference.includes("\\");
		assert.equal(sent.extends, relative ? join(root, reference) : reference);
		assert.equal(readFileSync(source, "utf8"), content);
	}
	const duplicate = '{"extends":"./first.json","\\u0045XTENDS":"./last.json","extends":null}';
	validateFenceConfigContent(duplicate, source, env);
	assert.equal(calls().at(-1).stdin, duplicate.replace('"./last.json"', JSON.stringify(join(root, "last.json"))));
	const folded = '{"EXTENDſ":"./last.json"}';
	validateFenceConfigContent(folded, source, env);
	assert.equal(calls().at(-1).stdin, folded.replace('"./last.json"', JSON.stringify(join(root, "last.json"))));
});

test("changes only the relative inheritance value in validation input", (t) => {
	const { root, env, calls } = fixture(t);
	const source = join(root, "proposal.json");
	const content = '{ "extends":"./first", "EXTENDS" : "./last", "extends":null, "value":9007199254740993, "exponent":1e400, "dup":1, "dup":2, "nested":{"extends":"./nested"}, "text":"\\\"extends\\\":\\\"./text\\\"" }\n';
	validateFenceConfigContent(content, source, env);
	assert.equal(calls()[0].stdin, content.replace('"./last"', JSON.stringify(join(root, "last"))));
	for (const original of [' {"extends":"code", "v":9007199254740993,"v":3} \n', '{"extends":null}', '{"extends":"/absolute/base"}', '{"extends":123,"EXTENDS":"./base"}']) {
		validateFenceConfigContent(original, source, env);
		assert.equal(calls().at(-1).stdin, original);
	}
});

test("rejects invalid content and unsupported stdin validation", (t) => {
	const { root, env, log, executable, calls } = fixture(t);
	const source = join(root, "proposal.json");
	for (const content of ["not json", "[]", "null", '"scalar"']) assert.throws(() => validateFenceConfigContent(content, source, env));
	writeExecutableScript(executable, `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), stdin: fs.readFileSync(0, 'utf8') }) + '\\n');
process.stderr.write('stdin unsupported'); process.exitCode = 1;
`);
	assert.throws(() => validateFenceConfigContent("{}", source, env), /stdin unsupported/);
	assert.equal(calls().length, 1);
	assert.deepEqual(calls()[0].args, ["config", "show", "--settings", "/dev/stdin"]);
});

test("validates stdin configuration with the selected native Fence", (t) => {
	const native = getFenceExecutableCommand(process.env);
	const { root, env, executable, log } = fixture(t);
	writeExecutableScript(executable, `
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const result = spawnSync(${JSON.stringify(native)}, process.argv.slice(2), { input: fs.readFileSync(0), encoding: 'utf8', env: process.env, timeout: 10000 });
if (result.error) throw result.error;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({stdout:result.stdout,stderr:result.stderr,status:result.status}) + '\\n');
process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exitCode = result.status ?? 1;
`);
	const homeBase = join(env.HOME, ".config", "fence");
	const xdgBase = join(env.XDG_CONFIG_HOME, "fence");
	mkdirSync(homeBase, { recursive: true }); mkdirSync(xdgBase, { recursive: true });
	const base = '{"network":{"allowedDomains":["base.fixture.invalid"]}}';
	writeFileSync(join(homeBase, "fence.json"), base); writeFileSync(join(xdgBase, "fence.json"), base);
	const inherited = join(root, "base.json");
	writeFileSync(inherited, '{"network":{"allowedDomains":["relative.fixture.invalid"]}}');
	const source = join(root, "proposal.json");
	const inputs = [
		'{"network":{"allowedDomains":["plain.fixture.invalid"]}}',
		'{"extends":"@base"}',
		'{"extends":"code"}',
		'{"extends":"./base.json"}',
		'{"extends":"missing-template","EXTENDS":"./base.json","extends":null}',
		'{"\\u0065xtendſ":"./base.json"}',
		'{"extends":"code","network":{"httpProxyPort":9007199254740993}}',
	];
	for (const content of inputs) {
		writeFileSync(source, content);
		const original = spawnSync(native, ["config", "show", "--settings", source], { env, encoding: "utf8", timeout: 10000 });
		assert.equal(original.status, 0, original.error?.message ?? original.stderr);
		validateFenceConfigContent(content, source, env);
		const recorded = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);
		assert.equal(recorded.stdout, original.stdout);
		assert.equal(recorded.status, 0);
		assert.equal(readFileSync(source, "utf8"), content);
		const effective = JSON.parse(recorded.stdout);
		if (content.includes("plain.fixture")) assert.ok(effective.network.allowedDomains.includes("plain.fixture.invalid"));
		if (content.includes("@base")) assert.ok(effective.network.allowedDomains.includes("base.fixture.invalid"));
		if (content.includes("base.json")) assert.ok(effective.network.allowedDomains.includes("relative.fixture.invalid"));
		if (content.includes("9007199254740993")) assert.match(recorded.stdout, /"httpProxyPort"\s*:\s*9007199254740993/);
	}
});
