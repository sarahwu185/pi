// The user's terminal over a loopback socket: an MXC sandbox has no console (and 0.1.9 has no `exec`), so the sandboxed pi
// connects out to the launcher and uses the socket as its stdin/stdout.
import { randomBytes } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import { clearLine, clearScreenDown, cursorTo, moveCursor } from "node:readline";
import { Readable, Writable } from "node:stream";
import { getNativePlatformHelper } from "@earendil-works/pi-tui";

const FRAME_INPUT = 0;
const FRAME_RESIZE = 1;
const HEADER_BYTES = 5;

export interface TerminalSize {
	columns: number;
	rows: number;
}

export interface SandboxTerminalServer {
	port: number;
	token: string;
	/** The authenticated socket, paused. */
	connected: Promise<Socket>;
	close(): void;
}

/** Listen on a loopback port; only a connection that sends the token first is accepted. */
export async function listenForSandbox(): Promise<SandboxTerminalServer> {
	const token = randomBytes(24).toString("hex");
	let server: Server | undefined;
	const connected = new Promise<Socket>((resolve) => {
		server = createServer((socket) => {
			let received = "";
			const onData = (chunk: Buffer) => {
				received += chunk.toString("latin1");
				const newline = received.indexOf("\n");
				if (newline < 0) {
					if (received.length > token.length + 2) socket.destroy();
					return;
				}
				socket.off("data", onData);
				if (received.slice(0, newline).trim() !== token) {
					socket.destroy();
					return;
				}
				// Paused so bytes that came with the token are not emitted before a reader attaches.
				socket.pause();
				const rest = Buffer.from(received.slice(newline + 1), "latin1");
				if (rest.length > 0) socket.unshift(rest);
				server?.close();
				resolve(socket);
			};
			socket.on("data", onData);
		});
	});
	const port = await new Promise<number>((resolve, reject) => {
		server!.once("error", reject);
		server!.listen(0, "127.0.0.1", () => {
			const address = server!.address();
			if (address && typeof address === "object") resolve(address.port);
			else reject(new Error("no port"));
		});
	});
	return { port, token, connected, close: () => server?.close() };
}

/** Forward the user's terminal through `socket` until the sandbox disconnects. */
export function forwardTerminal(socket: Socket): Promise<void> {
	const stdin = process.stdin;
	const stdout = process.stdout;
	socket.setNoDelay(true);
	const wasRaw = stdin.isRaw;
	stdin.setRawMode?.(true);
	// As in the TUI's own start: without it, Shift+Tab arrives as plain Tab.
	if (process.platform === "win32") getNativePlatformHelper()?.enableVirtualTerminalInput?.();
	const sendSize = () => socket.write(encodeFrame(FRAME_RESIZE, Buffer.from(JSON.stringify(sizeOf(stdout)))));
	const onInput = (data: Buffer) => socket.write(encodeFrame(FRAME_INPUT, data));
	sendSize();
	stdin.on("data", onInput);
	stdin.resume();
	stdout.on("resize", sendSize);
	socket.on("data", (data) => stdout.write(data));
	socket.resume();
	return new Promise((resolve) => {
		const finish = () => {
			stdin.off("data", onInput);
			stdout.off("resize", sendSize);
			// The sandbox's final reset can be lost when it exits.
			stdout.write("\x1b[?2004l\x1b[<u\x1b[?25h\r\n");
			stdin.setRawMode?.(wasRaw);
			stdin.pause();
			resolve();
		};
		socket.on("close", finish);
		socket.on("error", () => socket.destroy());
	});
}

function sizeOf(stdout: NodeJS.WriteStream): TerminalSize {
	return { columns: stdout.columns || 80, rows: stdout.rows || 24 };
}

function encodeFrame(kind: number, payload: Buffer): Buffer {
	const header = Buffer.alloc(HEADER_BYTES);
	header.writeUInt8(kind, 0);
	header.writeUInt32BE(payload.length, 1);
	return Buffer.concat([header, payload]);
}

export interface SandboxTerminalTarget {
	port: number;
	token: string;
	colorDepth: number;
}

/** In the sandbox: connect to the launcher and replace `process.stdin`/`stdout`/`stderr` once the first size arrived. */
export async function attachSandboxTerminal(target: SandboxTerminalTarget): Promise<void> {
	const socket = await new Promise<Socket>((resolve, reject) => {
		const client = connect({ host: "127.0.0.1", port: target.port }, () => resolve(client));
		client.once("error", reject);
	});
	socket.setNoDelay(true);
	socket.write(`${target.token}\n`);
	const input = new SandboxTerminalInput();
	const output = new SandboxTerminalOutput(socket, target.colorDepth);
	const firstSize = new Promise<void>((resolve) => {
		const decoder = new FrameDecoder((kind, payload) => {
			if (kind === FRAME_INPUT) input.push(payload);
			else if (kind === FRAME_RESIZE) {
				output.resize(JSON.parse(payload.toString("utf8")) as TerminalSize);
				resolve();
			}
		});
		socket.on("data", (chunk) => decoder.push(chunk));
	});
	socket.on("close", () => process.exit(129));
	socket.on("error", () => socket.destroy());
	await firstSize;
	for (const name of ["stdin", "stdout", "stderr"] as const) {
		Object.defineProperty(process, name, {
			configurable: true,
			enumerable: true,
			get: () => (name === "stdin" ? input : output),
		});
	}
}

class FrameDecoder {
	private buffer: Buffer = Buffer.alloc(0);
	private readonly onFrame: (kind: number, payload: Buffer) => void;

	constructor(onFrame: (kind: number, payload: Buffer) => void) {
		this.onFrame = onFrame;
	}

	push(chunk: Buffer): void {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		while (this.buffer.length >= HEADER_BYTES) {
			const length = this.buffer.readUInt32BE(1);
			if (this.buffer.length < HEADER_BYTES + length) return;
			const kind = this.buffer.readUInt8(0);
			const payload = this.buffer.subarray(HEADER_BYTES, HEADER_BYTES + length);
			this.buffer = this.buffer.subarray(HEADER_BYTES + length);
			this.onFrame(kind, payload);
		}
	}
}

/** Raw mode is set on the host terminal, so here it is only recorded. */
class SandboxTerminalInput extends Readable {
	readonly isTTY = true;
	isRaw = false;

	_read(): void {}

	setRawMode(mode: boolean): this {
		this.isRaw = mode;
		return this;
	}
}

class SandboxTerminalOutput extends Writable {
	readonly isTTY = true;
	columns = 80;
	rows = 24;
	private readonly socket: Socket;
	private readonly colorDepth: number;

	constructor(socket: Socket, colorDepth: number) {
		super({ decodeStrings: true });
		this.socket = socket;
		this.colorDepth = colorDepth;
	}

	resize(size: TerminalSize): void {
		const changed = size.columns !== this.columns || size.rows !== this.rows;
		this.columns = size.columns;
		this.rows = size.rows;
		if (changed) this.emit("resize");
	}

	_write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
		this.socket.write(chunk, callback);
	}

	getColorDepth(): number {
		return this.colorDepth;
	}

	hasColors(count = 16): boolean {
		return 2 ** this.colorDepth >= count;
	}

	getWindowSize(): [number, number] {
		return [this.columns, this.rows];
	}

	cursorTo(x: number, y?: number | (() => void), callback?: () => void): boolean {
		return typeof y === "number" ? cursorTo(this, x, y, callback) : cursorTo(this, x, undefined, y);
	}

	moveCursor(dx: number, dy: number, callback?: () => void): boolean {
		return moveCursor(this, dx, dy, callback);
	}

	clearLine(dir: -1 | 0 | 1, callback?: () => void): boolean {
		return clearLine(this, dir, callback);
	}

	clearScreenDown(callback?: () => void): boolean {
		return clearScreenDown(this, callback);
	}
}
