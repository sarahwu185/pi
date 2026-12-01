// Pinned Windows runtime for `pi sandbox`. Bumping a pin is a reviewed change.

export type WindowsArch = "x64" | "arm64";

export interface PinnedBinary {
	name: string;
	sha256: string;
}

export interface OpenShellPin {
	id: string;
	version: string;
	archiveUrl: string;
	archiveSha256: string;
	binaries: PinnedBinary[];
	signer: string;
}

export interface WxcExecPin {
	id: string;
	tarballUrl: string;
	tarballIntegrity: string;
	member: string;
	sha256: string;
	signer: string;
}

export interface BusyboxPin {
	id: string;
	url: string;
	sha256: string;
}

export interface WindowsRuntimePins {
	openshell: OpenShellPin;
	wxcExec: WxcExecPin;
	busybox: BusyboxPin;
}

const OPENSHELL_RELEASE = "https://github.com/ai-openshell/openshell/releases/download/v0.1.9";
const MXC_SDK_TARBALL = "https://registry.npmjs.org/@microsoft/mxc-sdk/-/mxc-sdk-1.0.1.tgz";
const MXC_SDK_INTEGRITY =
	"sha512-2cP925G5+lQyKzjBVha8uNtVd7XESgDBtgi1yCYYSo9M3xiFyZWtCO4SWPGTk509rdI6nqjyGcZxvEP3t6l8Hg==";
const BUSYBOX_VERSION = "FRP-6075-g169694ebd";

const WINDOWS_PINS: Record<WindowsArch, WindowsRuntimePins> = {
	x64: {
		openshell: {
			id: "openshell-windows-0.1.9-x64",
			version: "0.1.9",
			archiveUrl: `${OPENSHELL_RELEASE}/OpenShell-Windows-0.1.9-x64.zip`,
			archiveSha256: "f95c30cfc957d1d3150269c6e681c5cadec4a717408956e7ff3a9d265056ffc4",
			binaries: [
				{ name: "openshell.exe", sha256: "6ceb2c281e607b0dae48b58a04779c78e9747473db1f6006ba95b39326ae331d" },
				{
					name: "openshell-gateway.exe",
					sha256: "73693d257b7d04e7cff70fbb87469a2421e5ee835d7d8c01fe5efd7cdf8c36b3",
				},
				{
					name: "openshell-supervisor.exe",
					sha256: "5361660bcf9072b839786555387d60dbc1867be0c932ce2bd4b68792dc0c68c6",
				},
				{
					name: "openshell-windows-sandbox.exe",
					sha256: "168079859f5ff02983114f8878910e11604110082343f6e84b279ea7039c552e",
				},
			],
			signer: "NVIDIA Corporation",
		},
		wxcExec: {
			id: "mxc-sdk-1.0.1-x64",
			tarballUrl: MXC_SDK_TARBALL,
			tarballIntegrity: MXC_SDK_INTEGRITY,
			member: "package/bin/x64/wxc-exec.exe",
			sha256: "090f5d1f7bb93104ab08dcd4e8034ef954aeefcdaf6658dde5f7dff4cfc12f3a",
			signer: "Microsoft Corporation",
		},
		busybox: {
			id: `busybox-w32-${BUSYBOX_VERSION}-x64`,
			url: `https://frippery.org/files/busybox/busybox-w64u-${BUSYBOX_VERSION}.exe`,
			sha256: "6e263d154d8548d1eb936f65d1d8312c80df31c45974e48d6335e4dcc0f4f34c",
		},
	},
	arm64: {
		openshell: {
			id: "openshell-windows-0.1.9-arm64",
			version: "0.1.9",
			archiveUrl: `${OPENSHELL_RELEASE}/OpenShell-Windows-0.1.9-arm64.zip`,
			archiveSha256: "253413c616685ca1633a9f9d279ae4514c493a1a996c057e88feb53d9dba8131",
			binaries: [
				{ name: "openshell.exe", sha256: "b10173660cba40a99c5e929adfa08c72669d9bd485f95ef87a5d7b09c5d5b806" },
				{
					name: "openshell-gateway.exe",
					sha256: "94d9e156113f595cd3be53a7594db58fa5d8da2e29af46db01f884b8941bb0b1",
				},
				{
					name: "openshell-supervisor.exe",
					sha256: "0e64891ea7b641d498cf5a59d31bcf4555ae4a4a1e9500633cc1f4da78984348",
				},
				{
					name: "openshell-windows-sandbox.exe",
					sha256: "9b8e7ff97b2bb83093e8634800aa2df66309428922e20357ec82e65b09922d15",
				},
			],
			signer: "NVIDIA Corporation",
		},
		wxcExec: {
			id: "mxc-sdk-1.0.1-arm64",
			tarballUrl: MXC_SDK_TARBALL,
			tarballIntegrity: MXC_SDK_INTEGRITY,
			member: "package/bin/arm64/wxc-exec.exe",
			sha256: "91aa4171e8809f33f19622c381116188eab7d8c8cffad231230a31b58146ee77",
			signer: "Microsoft Corporation",
		},
		busybox: {
			id: `busybox-w32-${BUSYBOX_VERSION}-arm64`,
			url: `https://frippery.org/files/busybox/busybox-w64a-${BUSYBOX_VERSION}.exe`,
			sha256: "e67f873d19d58c535cc9f0c4965ffd622e19b7bab87e3da89cb2185fb54464d7",
		},
	},
};

/** Undefined where no signed Windows package exists. */
export function getWindowsRuntimePins(architecture: string): WindowsRuntimePins | undefined {
	if (architecture === "x64" || architecture === "arm64") return WINDOWS_PINS[architecture];
	return undefined;
}
