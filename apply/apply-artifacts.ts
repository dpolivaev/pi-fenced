import { join } from "node:path";
import { ArtifactAccessError, ArtifactDirectory, type ArtifactDirectoryDependencies } from "./artifact-directory.ts";
import { isValidRequestId } from "./request-contract.ts";
import type { AtomicApplyResult } from "./atomic-apply.ts";
import type { ApplyWorkflowPaths } from "./pi-fenced-apply.ts";

export interface ArtifactCleanupResult {
	removedRequestPaths: string[];
	removedProposalPaths: string[];
	error?: string;
}

export class ApplyArtifacts {
	private readonly paths: ApplyWorkflowPaths;
	private readonly directories: ArtifactDirectory[] = [];
	private control!: ArtifactDirectory;
	private proposals!: ArtifactDirectory;
	private backups!: ArtifactDirectory;

	private constructor(paths: ApplyWorkflowPaths) { this.paths = paths; }

	static async open(paths: ApplyWorkflowPaths,
		directoryDependencies?: Partial<ArtifactDirectoryDependencies>): Promise<ApplyArtifacts> {
		const artifacts = new ApplyArtifacts(paths);
		try {
			for (const key of ["control", "proposals", "backups"] as const) {
				const expected = artifacts.directories.flatMap((directory) => [...directory.snapshots]);
				const directory = await ArtifactDirectory.open(paths[`${key}Dir`], expected, directoryDependencies);
				artifacts[key] = directory;
				artifacts.directories.push(directory);
			}
			return artifacts;
		} catch (error) {
			try { await artifacts.close(); } catch { /* Preserve the acquisition failure. */ }
			throw error;
		}
	}

	async listRequests(): Promise<string[]> {
		return (await this.control.listNames()).filter((name) => name.startsWith("request-") && name.endsWith(".json"));
	}

	async readRequest(name: string): Promise<string | undefined> { return this.control.readText(name); }
	async readProposal(id: string): Promise<string | undefined> {
		if (!isValidRequestId(id)) throw new ArtifactAccessError("Invalid proposal identity");
		return this.proposals.readText(`${id}.json`);
	}

	private requestId(name: string): string | undefined {
		if (!name.startsWith("request-") || !name.endsWith(".json")) return undefined;
		const id = name.slice("request-".length, -".json".length);
		return isValidRequestId(id) ? id : undefined;
	}

	async pruneOrphans(requestNames: string[]): Promise<ArtifactCleanupResult> {
		const result: ArtifactCleanupResult = { removedRequestPaths: [], removedProposalPaths: [] };
		try {
			const referenced = new Set(requestNames.map((name) => this.requestId(name)).filter(Boolean));
			for (const name of await this.proposals.listNames()) {
				if (!name.endsWith(".json")) continue;
				const id = name.slice(0, -".json".length);
				if (!isValidRequestId(id) || referenced.has(id)) continue;
				if (await this.proposals.remove(name)) result.removedProposalPaths.push(join(this.paths.proposalsDir, name));
			}
		} catch (error) { result.error = error instanceof Error ? error.message : String(error); }
		return result;
	}

	async cleanup(requestNames: string[]): Promise<ArtifactCleanupResult> {
		const result: ArtifactCleanupResult = { removedRequestPaths: [], removedProposalPaths: [] };
		try {
			for (const name of requestNames) {
				if (!name.startsWith("request-") || !name.endsWith(".json")) throw new ArtifactAccessError("Unmanaged request entry");
				if (await this.control.remove(name)) result.removedRequestPaths.push(join(this.paths.controlDir, name));
			}
			for (const id of new Set(requestNames.map((name) => this.requestId(name)).filter(Boolean))) {
				const name = `${id}.json`;
				if (await this.proposals.remove(name)) result.removedProposalPaths.push(join(this.paths.proposalsDir, name));
			}
		} catch (error) { result.error = error instanceof Error ? error.message : String(error); }
		return result;
	}

	async createBackup(id: string, original?: string): Promise<AtomicApplyResult> {
		if (!isValidRequestId(id)) throw new ArtifactAccessError("Invalid backup identity");
		const directory = await this.backups.createChild(id);
		this.directories.push(directory);
		const name = original === undefined ? "target.missing" : "target.before.json";
		await directory.writeNewText(name, original ?? "missing\n");
		const path = join(this.paths.backupsDir, id, name);
		return original === undefined ? { backupMissingMarkerPath: path } : { backupPath: path };
	}

	async close(): Promise<void> {
		let failure: unknown;
		for (const directory of [...this.directories].reverse()) {
			try { await directory.close(); } catch (error) { failure ??= error; }
		}
		if (failure) throw failure;
	}
}
