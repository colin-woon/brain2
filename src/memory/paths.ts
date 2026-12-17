export const MAX_PATH_LENGTH = 200;
export const MAX_CONTENT_BYTES = 100_000;

const SEGMENT = /^[a-z0-9_-]+$/;

const RULES =
	"Paths must start with '/', end with '.md', and use only lowercase letters, digits, '-', '_' and '/' (e.g. '/people/sam.md').";

/** Returns an error message for an invalid memory path, or null if it is valid. */
export function validatePath(path: string): string | null {
	if (path.length > MAX_PATH_LENGTH) {
		return `Invalid path: longer than ${MAX_PATH_LENGTH} characters.`;
	}
	if (!path.startsWith("/") || !path.endsWith(".md")) {
		return `Invalid path '${path}'. ${RULES}`;
	}
	return checkSegments(path.slice(1, -".md".length), path);
}

/** Returns an error message for an invalid listing prefix, or null if it is valid. */
export function validatePrefix(prefix: string): string | null {
	if (prefix.length > MAX_PATH_LENGTH) {
		return `Invalid prefix: longer than ${MAX_PATH_LENGTH} characters.`;
	}
	if (!prefix.startsWith("/")) {
		return `Invalid prefix '${prefix}': it must start with '/'.`;
	}
	if (prefix === "/") return null;
	// Allow a trailing '/' (folder) or a partial name ('/people/sa'), plus an optional '.md'.
	let body = prefix.slice(1);
	if (body.endsWith("/")) body = body.slice(0, -1);
	else if (body.endsWith(".md")) body = body.slice(0, -".md".length);
	return checkSegments(body, prefix);
}

/** Returns an error message if the content is too large, or null. */
export function validateContent(content: string): string | null {
	const bytes = new TextEncoder().encode(content).length;
	if (bytes > MAX_CONTENT_BYTES) {
		return `Content is ${bytes} bytes; the limit is ${MAX_CONTENT_BYTES} bytes. Split it into several files.`;
	}
	return null;
}

function checkSegments(body: string, original: string): string | null {
	const segments = body.split("/");
	if (segments.some((s) => !SEGMENT.test(s))) {
		return `Invalid path '${original}'. ${RULES} Empty segments and '..' are not allowed.`;
	}
	return null;
}
