import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface DirectorySnapshot {
	path: string;
	device: string;
	inode: string;
}

export interface ArtifactDirectoryDependencies {
	spawnWorker(workerPath: string): ChildProcess;
}

export class ArtifactAccessError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ArtifactAccessError";
	}
}

function isSnapshot(value: unknown): value is DirectorySnapshot {
	if (!value || typeof value !== "object") return false;
	const entry = value as DirectorySnapshot;
	return typeof entry.path === "string" && typeof entry.device === "string" && typeof entry.inode === "string";
}

export class ArtifactDirectory {
	readonly snapshots: readonly DirectorySnapshot[];
	private readonly child: ChildProcess;
	private readonly dependencies: ArtifactDirectoryDependencies;
	private readonly path: string;
	private readonly pending = new Map<number, {
		command: string;
		name?: string;
		resolve(value: unknown): void;
		reject(error: ArtifactAccessError): void;
	}>();
	private nextId = 1;
	private failure?: ArtifactAccessError;
	private closing = false;
	private closePromise?: Promise<void>;
	private readonly exited: Promise<void>;
	private exitCode: number | null = null;
	private exitSignal: NodeJS.Signals | null = null;

	private constructor(path: string, dependencies: ArtifactDirectoryDependencies, child: ChildProcess,
		snapshots: DirectorySnapshot[], exited: Promise<void>) {
		this.path = path;
		this.dependencies = dependencies;
		this.child = child;
		this.snapshots = snapshots;
		this.exited = exited;
	}

	static async open(path: string, expected?: readonly DirectorySnapshot[],
		dependencies: Partial<ArtifactDirectoryDependencies> = {}): Promise<ArtifactDirectory> {
		const resolved: ArtifactDirectoryDependencies = {
			spawnWorker: (workerPath) => spawn(process.execPath, [workerPath], { stdio: ["ignore", "ignore", "ignore", "ipc"] }),
			...dependencies,
		};
		let child: ChildProcess;
		try { child = resolved.spawnWorker(fileURLToPath(new URL("./artifact-directory-worker.js", import.meta.url))); }
		catch (error) { throw new ArtifactAccessError(`Open artifact directory ${path}: ${String(error)}`); }
		let settleExit!: () => void;
		const exited = new Promise<void>((resolve) => { settleExit = resolve; });
		const directory = new ArtifactDirectory(path, resolved, child, [], exited);
		let resolveReady!: () => void;
		let rejectReady!: (error: ArtifactAccessError) => void;
		let ready = false;
		const initialized = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
		const fail = (message: string) => {
			directory.fail(message);
			if (!ready) rejectReady(directory.failure!);
		};
		child.on("message", (message: unknown) => {
			if (!ready) {
				if (!message || typeof message !== "object") { fail("Malformed initialization reply"); return; }
				const reply = message as { ready?: unknown; error?: unknown };
				if ("error" in reply) {
					fail(typeof reply.error === "string" && !("ready" in reply) ? reply.error : "Malformed initialization error reply");
					return;
				}
				if (!Array.isArray(reply.ready) || !reply.ready.length || !reply.ready.every(isSnapshot)) {
					fail("Malformed directory identities"); return;
				}
				(directory.snapshots as DirectorySnapshot[]).push(...reply.ready);
				ready = true;
				resolveReady();
				return;
			}
			directory.receive(message);
		});
		child.on("error", (error) => {
			fail(`Worker error: ${error.message}`);
			if (child.pid === undefined) settleExit();
		});
		child.on("disconnect", () => { if (!directory.closing) fail("Worker disconnected; pending effects are uncertain and will not be replayed"); });
		child.on("exit", (code, signal) => {
			directory.exitCode = code;
			directory.exitSignal = signal;
			settleExit();
			if (!directory.closing || directory.pending.size) fail("Worker exited; pending effects are uncertain and will not be replayed");
		});
		child.on("close", () => settleExit());
		try {
			child.send({ path, expected }, (error) => { if (error) fail(`Initialization send failed: ${error.message}`); });
			await initialized;
			return directory;
		} catch (error) {
			try { await directory.close(); } catch { /* Preserve the acquisition failure. */ }
			throw error;
		}
	}

	private fail(message: string): void {
		this.failure ??= new ArtifactAccessError(`Artifact directory ${this.path}: ${message}`);
		for (const operation of this.pending.values()) operation.reject(this.failure);
		this.pending.clear();
	}

	private receive(message: unknown): void {
		if (!message || typeof message !== "object") { this.fail("Malformed worker reply; effects are uncertain"); return; }
		const reply = message as { id?: number; value?: unknown; error?: unknown };
		const operation = this.pending.get(reply.id!);
		if (!Number.isSafeInteger(reply.id) || !operation) { this.fail("Unknown worker reply; effects are uncertain"); return; }
		if ("error" in reply) {
			if (typeof reply.error !== "string" || "value" in reply) {
				this.fail("Malformed worker error reply; effects are uncertain");
			} else {
				this.fail(`${operation.command}${operation.name === undefined ? "" : ` ${JSON.stringify(operation.name)}`} failed: ${reply.error}`);
			}
			return;
		}
		const value = reply.value;
		const valid = operation.command === "list" ? Array.isArray(value) && value.every((name) => typeof name === "string")
			: operation.command === "read" ? value === null || typeof value === "string"
			: operation.command === "remove" ? typeof value === "boolean"
			: operation.command === "mkdir" ? isSnapshot(value)
			: value === null;
		if (!valid) { this.fail(`Malformed ${operation.command} reply; effects are uncertain`); return; }
		this.pending.delete(reply.id!);
		operation.resolve(value);
	}

	private request(command: string, name?: string, content?: string): Promise<unknown> {
		if (this.failure) return Promise.reject(this.failure);
		if (this.closing && command !== "close") return Promise.reject(new ArtifactAccessError(`Artifact directory ${this.path} is closing`));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { command, name, resolve, reject });
			try {
				this.child.send({ id, command, name, content }, (error) => {
					if (error) this.fail(`${command} send failed; effects are uncertain: ${error.message}`);
				});
			} catch (error) { this.fail(`${command} send failed; effects are uncertain: ${String(error)}`); }
		});
	}

	async listNames(): Promise<string[]> { return await this.request("list") as string[]; }
	async readText(name: string): Promise<string | undefined> { return (await this.request("read", name) as string | null) ?? undefined; }
	async remove(name: string): Promise<boolean> { return await this.request("remove", name) as boolean; }
	async writeNewText(name: string, content: string): Promise<void> { await this.request("write-new", name, content); }
	async createChild(name: string): Promise<ArtifactDirectory> {
		const snapshot = await this.request("mkdir", name) as DirectorySnapshot;
		return ArtifactDirectory.open(join(this.path, name), [...this.snapshots, snapshot], this.dependencies);
	}

	close(): Promise<void> {
		this.closePromise ??= this.finishClose();
		return this.closePromise;
	}

	private async finishClose(): Promise<void> {
		this.closing = true;
		if (this.pending.size) this.fail("Closing with pending operations; effects are uncertain and will not be replayed");
		try {
			if (!this.failure && this.child.connected) await this.request("close");
		} finally {
			if (this.child.connected) this.child.disconnect();
			await this.exited;
			if (this.pending.size) this.fail("Closed with pending operations; effects are uncertain");
		}
		if (this.failure) throw this.failure;
		if (this.exitCode !== 0 || this.exitSignal) throw new ArtifactAccessError(`Artifact worker close failed for ${this.path}: ${this.exitSignal ?? this.exitCode}`);
	}
}
