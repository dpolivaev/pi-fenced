import { userInfo } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_PI_FENCED_TMP_PARENT = "/tmp";

export interface ResolvePiFencedRootInput {
	tmpParentDir?: string;
	uid?: number;
	userName?: string;
}

function sanitizeUserName(userName: string): string {
	return userName.trim().replace(/[^A-Za-z0-9._-]/g, "-");
}

function getDefaultUid(): number | undefined {
	if (typeof process.getuid !== "function") {
		return undefined;
	}

	const uid = process.getuid();
	return Number.isSafeInteger(uid) && uid >= 0 ? uid : undefined;
}

function getDefaultUserName(): string | undefined {
	const envUserName = process.env.USER?.trim() || process.env.USERNAME?.trim();
	if (envUserName) {
		return envUserName;
	}

	try {
		const resolvedUserName = userInfo().username.trim();
		return resolvedUserName.length > 0 ? resolvedUserName : undefined;
	} catch {
		return undefined;
	}
}

export function resolvePiFencedRoot(input: ResolvePiFencedRootInput = {}): string {
	const tmpParentDir = resolve(input.tmpParentDir ?? DEFAULT_PI_FENCED_TMP_PARENT);
	const uid = input.uid ?? (input.userName === undefined ? getDefaultUid() : undefined);
	if (uid !== undefined) {
		return join(tmpParentDir, `pi-fenced-${uid}`);
	}

	const sanitizedUserName = sanitizeUserName(
		input.userName ?? getDefaultUserName() ?? "unknown",
	);
	return join(tmpParentDir, `pi-fenced-${sanitizedUserName || "unknown"}`);
}
