/**
 * OSC 7501 formatting and gated stdout writer, free of pi imports so the
 * sequence can be verified without a terminal. Interactive TUI only, on a TTY,
 * with known support (PI_PROGRAM_STATUS=1 or HC_TERMINAL_ID set);
 * PI_PROGRAM_STATUS=0 is a hard off switch, and print/JSON/RPC never write.
 */

export type ProgramStatusState = "working" | "done" | "idle";
export type ProgramStatusMode = "tui" | "rpc" | "json" | "print";
export type ProgramStatusApp = "pi" | "pi-subagent";

export interface ProgramStatus {
	state: ProgramStatusState;
	app: ProgramStatusApp;
	message?: string;
}

const ESC = "\x1b";
const OSC_TERMINATOR = "\x1b\\";
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/g;
const MAX_MESSAGE_BYTES = 2048;

function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		const charBytes = Buffer.byteLength(char, "utf8");
		if (bytes + charBytes > maxBytes) break;
		bytes += charBytes;
		end += char.length;
	}
	return text.slice(0, end);
}

export function formatProgramStatus(status: ProgramStatus): string {
	if (status.state !== "working" && status.state !== "done" && status.state !== "idle") {
		throw new Error(`Unsupported program status state: ${String(status.state)}`);
	}
	const pairs = [`state=${status.state}`, `app=${status.app}`];
	const message = truncateUtf8((status.message ?? "").replace(CONTROL_CHARACTERS, " ").trim(), MAX_MESSAGE_BYTES);
	if (message !== "") {
		pairs.push(`msg=${Buffer.from(message, "utf8").toString("base64")}`);
	}
	return `${ESC}]7501;${pairs.join(":")}${OSC_TERMINATOR}`;
}

export function writeProgramStatus(status: ProgramStatus, mode?: ProgramStatusMode): boolean {
	if (!process.stdout.isTTY) return false;
	if (process.env.PI_PROGRAM_STATUS === "0") return false;
	if (mode !== "tui") return false;
	const optedIn = process.env.PI_PROGRAM_STATUS === "1";
	const inHerdrCore = Boolean(process.env.HC_TERMINAL_ID);
	if (!optedIn && !inHerdrCore) return false;
	process.stdout.write(formatProgramStatus(status));
	return true;
}
