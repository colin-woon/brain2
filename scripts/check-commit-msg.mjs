import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const ALLOWED_TYPES = [
	"feat",
	"fix",
	"docs",
	"test",
	"chore",
	"refactor",
	"perf",
	"ci",
	"build",
];

const SUBJECT_RE = new RegExp(`^(${ALLOWED_TYPES.join("|")}): ([a-z0-9].*)$`);
const TRAILER_RE = /^[A-Za-z][A-Za-z0-9-]+: .+$/;
const MAX_LINE_LEN = 72;

function loadMessage(arg) {
	if (arg) {
		return readFileSync(arg, "utf8");
	}
	return execFileSync("git", ["log", "-1", "--pretty=%B"], {
		encoding: "utf8",
	});
}

function validateCommitMessage(raw) {
	const errors = [];
	const lines = raw
		.replace(/\r\n/g, "\n")
		.split("\n")
		.filter((line) => !line.startsWith("#"));

	while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
		lines.pop();
	}

	if (lines.length === 0) {
		return ["Commit message is empty."];
	}

	const subject = lines[0];
	if (subject.startsWith("Merge ")) {
		return [];
	}

	if (!SUBJECT_RE.test(subject)) {
		errors.push(
			`Subject must match "<type>: <lowercase summary>" using one of: ${ALLOWED_TYPES.join(", ")}.`,
		);
	}
	if (subject.length > MAX_LINE_LEN) {
		errors.push(
			`Subject is ${subject.length} chars (max ${MAX_LINE_LEN}). Shorten it.`,
		);
	}
	if (subject.endsWith(".")) {
		errors.push("Subject must not end with a trailing period.");
	}

	if (lines.length === 1) {
		return errors;
	}

	if (lines[1] !== "") {
		errors.push("Leave one blank line between the subject and body.");
	}

	const rest = lines.slice(2);
	let trailerStart = rest.length;
	for (let i = rest.length - 1; i >= 0; i--) {
		if (TRAILER_RE.test(rest[i])) {
			trailerStart = i;
		} else {
			break;
		}
	}

	const hasTrailers = trailerStart < rest.length;
	let bodyEnd = trailerStart;
	if (hasTrailers && trailerStart > 0) {
		if (rest[trailerStart - 1] !== "") {
			errors.push("Separate trailers from the bullet body with a blank line.");
		} else {
			bodyEnd = trailerStart - 1;
		}
	}

	const bodyLines = rest.slice(0, bodyEnd);
	for (let i = 0; i < bodyLines.length; i++) {
		const line = bodyLines[i];
		const lineNum = i + 3;
		if (line === "") {
			continue;
		}
		if (line.length > MAX_LINE_LEN) {
			errors.push(
				`Line ${lineNum} is ${line.length} chars (max ${MAX_LINE_LEN}). Wrap at 72 chars with two-space continuation.`,
			);
		}
		const isBullet = line.startsWith("* ");
		const isContinuation = line.startsWith("  ") && !line.startsWith("   ");
		if (!isBullet && !isContinuation) {
			errors.push(
				`Line ${lineNum} must start with "* " (bullet) or two spaces (continuation), never a paragraph.`,
			);
		}
	}

	return errors;
}

const message = loadMessage(process.argv[2]);
const errors = validateCommitMessage(message);

if (errors.length > 0) {
	console.error("Commit message violates AGENTS.md rules:");
	for (const err of errors) {
		console.error(`  - ${err}`);
	}
	process.exit(1);
}

console.log("Commit message OK.");
