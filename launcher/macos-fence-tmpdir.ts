import { chmodSync, lstatSync, mkdirSync, type Stats } from "node:fs";
import { resolve } from "node:path";

export const MACOS_FENCE_TMPDIR = "/tmp/fence";
export const MACOS_FENCE_TMPDIR_MODE = 0o1777;
const MACOS_FENCE_TMPDIR_CREATE_MODE = 0o777;

export interface PrepareMacosFenceTmpDirInput {
	path?: string;
	currentUid?: number;
}

export interface PrepareMacosFenceTmpDirResult {
	path: string;
	created: boolean;
	permissionsAdjusted: boolean;
	warningMessage?: string;
}

export interface PrepareMacosFenceTmpDirFileOps {
	chmodSync: (pathValue: string, mode: number) => void;
	lstatSync: (pathValue: string) => Stats;
	mkdirSync: (pathValue: string, mode: number) => void;
}

function defaultCurrentUid(): number | undefined {
	if (typeof process.getuid !== "function") {
		return undefined;
	}

	const uid = process.getuid();
	return Number.isSafeInteger(uid) && uid >= 0 ? uid : undefined;
}

function isFenceTmpDirUsableForAnyUser(mode: number): boolean {
	return (mode & MACOS_FENCE_TMPDIR_MODE) === MACOS_FENCE_TMPDIR_MODE;
}

function readDirectoryStats(
	pathValue: string,
	fileOps: PrepareMacosFenceTmpDirFileOps,
): Stats {
	const stats = fileOps.lstatSync(pathValue);
	if (stats.isSymbolicLink()) {
		throw new Error(`${pathValue} must not be a symlink`);
	}
	if (!stats.isDirectory()) {
		throw new Error(`${pathValue} must be a directory`);
	}
	return stats;
}

export function prepareMacosFenceTmpDir(
	input: PrepareMacosFenceTmpDirInput = {},
	fileOps: PrepareMacosFenceTmpDirFileOps = {
		chmodSync,
		lstatSync,
		mkdirSync: (pathValue, mode) => mkdirSync(pathValue, { mode }),
	},
): PrepareMacosFenceTmpDirResult {
	const pathValue = resolve(input.path ?? MACOS_FENCE_TMPDIR);
	const currentUid = input.currentUid ?? defaultCurrentUid();

	let created = false;
	try {
		fileOps.mkdirSync(pathValue, MACOS_FENCE_TMPDIR_CREATE_MODE);
		created = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
			throw error;
		}
	}

	const stats = readDirectoryStats(pathValue, fileOps);
	const ownsDirectory = currentUid === undefined || stats.uid === currentUid;

	if (!ownsDirectory) {
		return {
			path: pathValue,
			created,
			permissionsAdjusted: false,
			warningMessage: isFenceTmpDirUsableForAnyUser(stats.mode)
				? undefined
				: `${pathValue} is owned by uid ${stats.uid} with mode ${(stats.mode & 0o7777).toString(8)}; ` +
					`launcher cannot adjust it for current uid ${currentUid}.`,
		};
	}

	const needsPermissionAdjustment = !isFenceTmpDirUsableForAnyUser(stats.mode);
	if (needsPermissionAdjustment) {
		fileOps.chmodSync(pathValue, MACOS_FENCE_TMPDIR_MODE);
	}

	return {
		path: pathValue,
		created,
		permissionsAdjusted: needsPermissionAdjustment,
	};
}
