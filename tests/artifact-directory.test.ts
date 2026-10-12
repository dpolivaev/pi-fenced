import assert from "node:assert/strict";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ArtifactAccessError, ArtifactDirectory } from "../apply/artifact-directory.ts";
import { controlledArtifactWorker } from "./artifact-worker-fixture.ts";
import { createPiTempRoot } from "./tmp-paths.ts";

function fixture(t: test.TestContext) {
	const root = createPiTempRoot("artifact-directory-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const owned = join(root, "owned");
	const external = join(root, "external");
	mkdirSync(owned); mkdirSync(external);
	return { root, owned, external };
}

async function closeFailed(directory: ArtifactDirectory) {
	await assert.rejects(directory.close(), ArtifactAccessError);
}

test("keeps file operations in the acquired directory", async (t) => {
	const { root, owned, external } = fixture(t);
	const moved = join(root, "moved");
	writeFileSync(join(owned, "victim.json"), "owned");
	writeFileSync(join(external, "victim.json"), "sentinel");
	const directory = await ArtifactDirectory.open(owned, undefined, controlledArtifactWorker(root, `
fileOps.unlinkSync = (name) => {
  fs.renameSync(${JSON.stringify(owned)}, ${JSON.stringify(moved)});
  fs.symlinkSync(${JSON.stringify(external)}, ${JSON.stringify(owned)});
  return fs.unlinkSync(name);
};`));
	assert.equal(await directory.remove("victim.json"), true);
	assert.equal(existsSync(join(moved, "victim.json")), false);
	assert.equal(readFileSync(join(external, "victim.json"), "utf8"), "sentinel");
	await assert.rejects(directory.listNames(), /attachment changed/);
	await closeFailed(directory);
});

test("rejects a different directory during acquisition", async (t) => {
	const { root, owned, external } = fixture(t);
	const accessed = join(root, "accessed");
	const moved = join(root, "moved");
	writeFileSync(join(external, "victim.json"), "sentinel");
	await assert.rejects(ArtifactDirectory.open(owned, undefined, controlledArtifactWorker(root, `
processOps.chdir = (name) => {
  if (name === 'owned') {
    fs.renameSync(${JSON.stringify(owned)}, ${JSON.stringify(moved)});
    fs.symlinkSync(${JSON.stringify(external)}, ${JSON.stringify(owned)});
  }
  process.chdir(name);
};
fileOps.readFileSync = (...args) => { fs.writeFileSync(${JSON.stringify(accessed)}, 'read'); return fs.readFileSync(...args); };
fileOps.unlinkSync = (...args) => { fs.writeFileSync(${JSON.stringify(accessed)}, 'remove'); return fs.unlinkSync(...args); };
fileOps.mkdirSync = (...args) => { fs.writeFileSync(${JSON.stringify(accessed)}, 'create'); return fs.mkdirSync(...args); };
`)), /changed during acquisition/);
	assert.equal(existsSync(accessed), false);
	assert.equal(readFileSync(join(external, "victim.json"), "utf8"), "sentinel");
	// Two distinct full integer identities that Number conversion would collapse.
	await assert.rejects(ArtifactDirectory.open(external, undefined, controlledArtifactWorker(root, `
let firstFd;
let nextEnteredFd;
fileOps.openSync = (...args) => {
  const fd = fs.openSync(...args);
  if (args[0] === 'external') firstFd = fd;
  else if (args[0] === '.' && firstFd !== undefined) nextEnteredFd = fd;
  return fd;
};
fileOps.fstatSync = (...args) => {
  const info = fs.fstatSync(...args);
  if (args[0] === firstFd || args[0] === nextEnteredFd) {
    const value = Object.create(info);
    value.dev = 9007199254740992n;
    value.ino = args[0] === firstFd ? 9007199254740992n : 9007199254740993n;
    return value;
  }
  return info;
};`)), /changed during acquisition/);
});

test("rejects unsafe entry names before file operations", async (t) => {
	const { owned } = fixture(t);
	for (const name of ["../outside", "a/b", "\0", ".", "..", ""]) {
		const directory = await ArtifactDirectory.open(owned);
		await assert.rejects(directory.remove(name), /Invalid direct artifact entry name/);
		await closeFailed(directory);
	}
});

test("keeps the launcher working directory unchanged", async (t) => {
	const { owned, external } = fixture(t);
	const before = process.cwd();
	const first = await ArtifactDirectory.open(owned);
	const second = await ArtifactDirectory.open(external, first.snapshots);
	assert.equal(process.cwd(), before);
	await first.writeNewText("sample.json", "sample");
	assert.equal(await first.readText("sample.json"), "sample");
	assert.equal(await second.readText("missing.json"), undefined);
	await first.close(); await second.close();
	assert.equal(process.cwd(), before);
});

test("closes workers after failed initialization and processing", async (t) => {
	const { root, owned, external } = fixture(t);
	const alias = join(root, "alias");
	symlinkSync(external, alias);
	let child: ChildProcess;
	const dependencies = { spawnWorker(path: string) {
		child = spawn(process.execPath, [path], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
		return child;
	} };
	await assert.rejects(ArtifactDirectory.open(alias, undefined, dependencies), ArtifactAccessError);
	assert.notEqual(child!.exitCode, null);
	assert.equal(child!.connected, false);

	const directory = await ArtifactDirectory.open(owned, undefined, dependencies);
	child!.kill();
	await assert.rejects(directory.listNames(), ArtifactAccessError);
	await closeFailed(directory);
	assert.equal(child!.connected, false);

	for (const reply of [
		"{ id: reply.id, value: 123 }",
		"{ id: reply.id, value: [], error: 123 }",
		"{ id: reply.id, value: [], error: 'inconsistent reply' }",
		"{ id: reply.id + 1, value: [] }",
	]) {
		const malformed = await ArtifactDirectory.open(owned, undefined, controlledArtifactWorker(root, `
processOps.send = (reply, callback) => process.send(reply.id ? ${reply} : reply, callback);
`));
		await assert.rejects(malformed.listNames(), /Malformed|Unknown/);
		await closeFailed(malformed);
	}
	await assert.rejects(ArtifactDirectory.open(owned, undefined, controlledArtifactWorker(root, `
processOps.send = (reply, callback) => process.send(reply.ready ? { ready: reply.ready, error: 123 } : reply, callback);
`)), /Malformed initialization error reply/);

	const closeError = await ArtifactDirectory.open(owned, undefined, controlledArtifactWorker(root, `
const retained = new Set();
let first = true;
fileOps.openSync = (...args) => {
  const fd = fs.openSync(...args);
  if (first || args[0] !== '.') retained.add(fd);
  first = false;
  return fd;
};
fileOps.closeSync = (fd) => {
  if (retained.has(fd)) throw new Error('forced descriptor close failure');
  return fs.closeSync(fd);
};
`));
	await assert.rejects(closeError.close(), /forced descriptor close failure/);

	const normal = await ArtifactDirectory.open(owned);
	await normal.close(); await normal.close();
});

test("does not replay a file operation after its reply is lost", async (t) => {
	const { root, owned } = fixture(t);
	const log = join(root, "operations");
	writeFileSync(join(owned, "victim.json"), "owned");
	const directory = await ArtifactDirectory.open(owned, undefined, controlledArtifactWorker(root, `
fileOps.unlinkSync = (name) => { fs.appendFileSync(${JSON.stringify(log)}, name + '\\n'); return fs.unlinkSync(name); };
processOps.send = (reply, callback) => {
  if (reply.id && reply.value === true) { process.disconnect(); return; }
  process.send(reply, callback);
};`));
	await assert.rejects(directory.remove("victim.json"), /uncertain.*not.*replayed/);
	await closeFailed(directory);
	assert.equal(existsSync(join(owned, "victim.json")), false);
	assert.equal(readFileSync(log, "utf8"), "victim.json\n");
});

test("supports native temporary directory aliases", async (t) => {
	const { owned } = fixture(t);
	const directory = await ArtifactDirectory.open(owned);
	assert.ok(directory.snapshots.every((snapshot) => typeof snapshot.device === "string" && typeof snapshot.inode === "string"));
	if (process.platform === "darwin") assert.ok(directory.snapshots.some((snapshot) => snapshot.path === "/private/tmp" || snapshot.path === "/private/var"));
	await directory.close();
});
