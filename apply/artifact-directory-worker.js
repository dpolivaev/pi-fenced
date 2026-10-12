import * as fs from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Private IPC worker. All entry operations run relative to its pinned cwd. */
export function runArtifactDirectoryWorker(fileOps = fs, processOps = process) {
	const descriptors = [];
	let snapshots = [];
	let initialized = false;
	let finished = false;
	const flags = fileOps.constants;
	const directoryFlags = flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW;
	const stat = (path) => fileOps.lstatSync(path, { bigint: true });
	const fstat = (fd) => fileOps.fstatSync(fd, { bigint: true });
	const identity = (path, value) => ({ path, device: String(value.dev), inode: String(value.ino) });
	const matches = (snapshot, value) => snapshot.device === String(value.dev) && snapshot.inode === String(value.ino);
	const describe = (error) => error instanceof Error ? error.message : String(error);

	function closeDescriptors() {
		let failure;
		for (const fd of descriptors.splice(0).reverse()) {
			try { fileOps.closeSync(fd); } catch (error) { failure ??= error; }
		}
		if (failure) throw failure;
	}

	function finish(code) {
		if (finished) return;
		finished = true;
		try { closeDescriptors(); } catch { code = 1; }
		processOps.exit(code);
	}

	function send(reply, exitCode) {
		processOps.send(reply, (error) => {
			if (error) finish(1);
			else if (exitCode !== undefined) finish(exitCode);
		});
	}

	function physicalPath(path) {
		if (!isAbsolute(path)) throw new Error("Artifact directory path must be absolute");
		path = resolve(path);
		if (processOps.platform !== "darwin") return path;
		for (const alias of ["/tmp", "/var"]) {
			if (path !== alias && !path.startsWith(`${alias}/`)) continue;
			const info = stat(alias);
			const destination = `/private${alias}`;
			if (!info.isSymbolicLink() || info.uid !== 0n || ![destination, destination.slice(1)].includes(fileOps.readlinkSync(alias))) {
				throw new Error(`Unsafe system directory alias: ${alias}`);
			}
			return destination + path.slice(alias.length);
		}
		return path;
	}

	function acquire(path, expected = []) {
		if (!Array.isArray(expected) || expected.some((entry) => !entry ||
			typeof entry.path !== "string" || typeof entry.device !== "string" || typeof entry.inode !== "string")) {
			throw new Error("Malformed expected directory identities");
		}
		const physical = physicalPath(path);
		processOps.chdir("/");
		let prefix = "/";
		for (const component of [".", ...physical.split("/").filter(Boolean)]) {
			let fd;
			try {
				fd = fileOps.openSync(component, directoryFlags);
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
				fileOps.mkdirSync(component, { mode: 0o700 });
				fd = fileOps.openSync(component, directoryFlags);
			}
			descriptors.push(fd);
			const opened = fstat(fd);
			if (!opened.isDirectory()) throw new Error(`Not a directory: ${prefix}`);
			processOps.chdir(component);
			const enteredFd = fileOps.openSync(".", directoryFlags);
			let entered;
			try { entered = fstat(enteredFd); } finally { fileOps.closeSync(enteredFd); }
			if (component !== ".") prefix = join(prefix, component);
			const snapshot = identity(prefix, opened);
			if (!entered.isDirectory() || !matches(snapshot, entered)) {
				throw new Error(`Directory changed during acquisition: ${prefix}`);
			}
			const prior = expected.find((entry) => entry.path === prefix);
			if (prior && !matches(prior, opened)) throw new Error(`Directory identity changed: ${prefix}`);
			snapshots.push(snapshot);
		}
		checkAttachment();
	}

	function checkAttachment() {
		for (const snapshot of snapshots) {
			const current = stat(snapshot.path);
			if (!current.isDirectory() || !matches(snapshot, current)) {
				throw new Error(`Directory attachment changed: ${snapshot.path}`);
			}
		}
	}

	function entryName(name) {
		if (typeof name !== "string" || !name || name.includes("/") || name.includes("\0") || name === "." || name === "..") {
			throw new Error("Invalid direct artifact entry name");
		}
		return name;
	}

	function operate(message) {
		const { command } = message;
		if (!["list", "read", "remove", "mkdir", "write-new", "close"].includes(command)) {
			throw new Error("Unknown artifact directory command");
		}
		if (command === "close") {
			closeDescriptors();
			return null;
		}
		const name = command === "list" ? undefined : entryName(message.name);
		if (command === "write-new" && typeof message.content !== "string") throw new Error("Invalid artifact content");
		checkAttachment();
		if (command === "list") return fileOps.readdirSync(".").sort();
		if (command === "remove") {
			try { fileOps.unlinkSync(name); return true; }
			catch (error) { if (error.code === "ENOENT") return false; throw error; }
		}
		if (command === "mkdir") {
			fileOps.mkdirSync(name, { mode: 0o700 });
			const fd = fileOps.openSync(name, directoryFlags);
			descriptors.push(fd);
			const opened = fstat(fd);
			const snapshot = identity(join(snapshots.at(-1).path, name), opened);
			const linked = stat(name);
			if (!opened.isDirectory() || !linked.isDirectory() || !matches(snapshot, linked)) {
				throw new Error(`Created directory identity changed: ${name}`);
			}
			return snapshot;
		}
		let fd;
		try {
			fd = fileOps.openSync(name, command === "read"
				? flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK
				: flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, 0o600);
		} catch (error) {
			if (command === "read" && error.code === "ENOENT") return null;
			throw error;
		}
		try {
			const info = fstat(fd);
			if (!info.isFile() || info.nlink !== 1n) throw new Error(`Not a singly linked regular file: ${name}`);
			if (command === "read") return fileOps.readFileSync(fd, "utf8");
			fileOps.writeFileSync(fd, message.content, "utf8");
			return null;
		} finally { fileOps.closeSync(fd); }
	}

	processOps.on("disconnect", () => finish(0));
	processOps.on("message", (message) => {
		if (finished) return;
		if (!initialized) {
			try {
				if (!message || typeof message.path !== "string") throw new Error("Malformed artifact initialization");
				acquire(message.path, message.expected);
				initialized = true;
				send({ ready: snapshots });
			} catch (error) { send({ error: describe(error) }, 1); }
			return;
		}
		if (!message || !Number.isSafeInteger(message.id) || message.id < 1) {
			send({ error: "Malformed artifact operation" }, 1);
			return;
		}
		try {
			const value = operate(message);
			send({ id: message.id, value }, message.command === "close" ? 0 : undefined);
		} catch (error) {
			send({ id: message.id, error: describe(error) }, message.command === "close" ? 1 : undefined);
		}
	});
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	runArtifactDirectoryWorker();
}
