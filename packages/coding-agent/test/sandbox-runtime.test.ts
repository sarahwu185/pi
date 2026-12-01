import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expectSigner } from "../src/sandbox/runtime.ts";

const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
// Windows' own binaries are signed by "Microsoft Windows"; paths with spaces must survive the PowerShell call.
const signedFiles = [join(system32, "notepad.exe"), join(system32, "WindowsPowerShell", "v1.0", "powershell.exe")];

describe.skipIf(process.platform !== "win32")("sandbox runtime signature check", () => {
	it("accepts files signed by the expected publisher", () => {
		expect(() => expectSigner(signedFiles, "Microsoft Windows")).not.toThrow();
	});

	it("refuses files signed by another publisher, naming the actual signer", () => {
		expect(() => expectSigner(signedFiles, "NVIDIA Corporation")).toThrow(
			/not validly signed by NVIDIA Corporation.*Microsoft Windows/,
		);
	});
});
