import { connect, type Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { listenForSandbox } from "../src/sandbox/sandbox-terminal.ts";

function connectTo(port: number): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = connect({ host: "127.0.0.1", port }, () => resolve(socket));
		socket.once("error", reject);
	});
}

function waitForClose(socket: Socket): Promise<void> {
	return new Promise((resolve) => socket.once("close", () => resolve()));
}

describe("sandbox terminal listener", () => {
	it("drops a connection with the wrong token and accepts the sandbox's", async () => {
		const listener = await listenForSandbox();
		try {
			const intruder = await connectTo(listener.port);
			intruder.on("error", () => undefined);
			intruder.write("not-the-token\n");
			await waitForClose(intruder);

			const sandbox = await connectTo(listener.port);
			sandbox.write(`${listener.token}\nfirst output`);
			const accepted = await listener.connected;
			const received = await new Promise<string>((resolve) => {
				accepted.once("data", (data) => resolve(String(data)));
				accepted.resume();
			});
			// Bytes sent right after the token are not lost.
			expect(received).toBe("first output");
			sandbox.destroy();
			accepted.destroy();
		} finally {
			listener.close();
		}
	});
});
