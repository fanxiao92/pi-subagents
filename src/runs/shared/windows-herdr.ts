import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "../../shared/utils.ts";
import { stableJsonDigest } from "../../shared/launch-contract.ts";
import type { HerdrRemoteGitStatus, PlacementMachineReference } from "../../shared/types.ts";
import type { HerdrRunIdentity } from "./herdr-placed-run.ts";
import { herdrPiRunDir } from "./herdr-pi-protocol.ts";

// Node's mode bits don't set a Windows DACL. Use Windows PowerShell's inbox .NET
// security APIs, never shell command interpolation or an executable from the checkout.
const windowsSecurity = String.raw`
$ErrorActionPreference = 'Stop'
trap { [Console]::Error.WriteLine(('check:{0}:{1}' -f $_.InvocationInfo.ScriptLineNumber,$_.Exception.GetBaseException().GetType().Name)); exit 1 }
$p = $env:PI_HERDR_CHECK | ConvertFrom-Json
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
function CheckAcl($acl) {
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { throw 'owner' }
  $allowed = $false
  foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    # Herdr 0.9.5 grants LocalSystem and its user; our own directories and pipe only the user.
    if ($p.control -and $rule.IdentityReference.Value -eq 'S-1-5-18') { continue }
    if ($rule.AccessControlType -eq 'Allow') {
      if ($rule.IdentityReference -ne $sid) { throw 'acl' }
      $allowed = $true
    }
  }
  if (!$allowed) { throw 'missing acl' }
}
if ($p.dirs) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  foreach ($dir in $p.dirs) {
    if ($p.create) { [void][IO.Directory]::CreateDirectory($dir,$acl) }
    if ([IO.File]::GetAttributes($dir) -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
    CheckAcl ([IO.Directory]::GetAccessControl($dir))
  }
}
foreach ($file in $p.files) {
  if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
  CheckAcl ([IO.File]::GetAccessControl($file))
}
if ($p.pipe) {
  Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class PipeOwner {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle handle, out uint processId);
}
'@
  $rights = [IO.Pipes.PipeAccessRights]::ReadWrite
  if ($p.protect) { $rights = $rights -bor [IO.Pipes.PipeAccessRights]::ChangePermissions }
  $pipe = [IO.Pipes.NamedPipeClientStream]::new('.',$p.pipe,$rights,'None','Identification','None')
  try {
    $pipe.Connect(5000)
    [uint32]$owner = 0
    if (![PipeOwner]::GetNamedPipeServerProcessId($pipe.SafePipeHandle,[ref]$owner) -or $owner -ne $p.pid) { throw 'pid' }
    if ($p.control) {
      $server = [Diagnostics.Process]::GetProcessById($owner)
      # Herdr's marker is PID:Unix-nanoseconds. Reject a recycled PID.
      $start = $server.StartTime.ToUniversalTime().Ticks - 621355968000000000L
      if ($server.ProcessName -ne 'herdr' -or ($start * 100L) -gt [long]$p.markerTime) { throw 'server' }
      if ($p.parentPid) {
        # The original Pi must still own delivery. A later process may reuse its PID and transcript.
        $parent = [Diagnostics.Process]::GetProcessById($p.parentPid)
        $born = $parent.StartTime.ToUniversalTime().Ticks - 621355968000000000L
        if ($born -gt ([long]$p.observedAt * 10000L)) { throw 'parent' }
      }
    }
    if ($p.protect) {
      $acl = [IO.Pipes.PipeSecurity]::new()
      $acl.SetAccessRuleProtection($true,$false)
      $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid,'FullControl','Allow'))
      $pipe.SetAccessControl($acl)
    }
    CheckAcl ($pipe.GetAccessControl())
  } finally { $pipe.Dispose() }
}
`;

async function checkSecurity(params: { pipe?: string; pid?: number; control?: boolean; markerTime?: string; parentPid?: number; observedAt?: number; protect?: boolean; dirs?: string[]; files?: string[]; create?: boolean }): Promise<void> {
	const root = process.env.SystemRoot;
	if (process.platform !== "win32" || !root || !/^[A-Za-z]:\\/u.test(root)) throw new Error("Windows security APIs unavailable.");
	try {
		await promisify(execFile)(path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsSecurity], {
			windowsHide: true, timeout: 10_000, maxBuffer: 4096, env: { SystemRoot: root, WINDIR: root, TEMP: process.env.TEMP, TMP: process.env.TMP, PI_HERDR_CHECK: JSON.stringify(params) },
		});
	} catch (error) {
		const reason = /check:\d+:[A-Za-z]+/u.exec(String((error as { stderr?: unknown }).stderr))?.[0] ?? "security API unavailable";
		throw new Error(`Cannot verify Windows pipe or private directory ownership (${reason}).`);
	}
}

export function uniqueSnapshotEntry(entries: unknown, key: string, id: unknown): Record<string, unknown> | undefined {
	if (!Array.isArray(entries) || typeof id !== "string" || !id.trim()) return undefined;
	const matches = entries.filter((entry): entry is Record<string, unknown> => entry?.[key] === id);
	return matches.length === 1 ? matches[0] : undefined;
}

// The Herdr Pi integration reports the session file when persisted, otherwise the native id.
// Both indexes must agree and neither may associate that session with a second terminal.
export function windowsPiMatches(snapshot: Record<string, unknown>, identity: { workspaceId: string; tabId: string; paneId: string; terminalId: string; sessionId: string; sessionFile?: string | null; agentName?: string }): boolean {
	if (!uniqueSnapshotEntry(snapshot.workspaces, "workspace_id", identity.workspaceId)
		|| uniqueSnapshotEntry(snapshot.tabs, "tab_id", identity.tabId)?.workspace_id !== identity.workspaceId) return false;
	// agent.prompt addresses a name, not a terminal. A recycled name must not redirect a request.
	if (identity.agentName && uniqueSnapshotEntry(snapshot.agents, "name", identity.agentName)?.terminal_id !== identity.terminalId) return false;
	const file = identity.sessionFile && path.isAbsolute(identity.sessionFile) ? identity.sessionFile : undefined;
	return [snapshot.panes, snapshot.agents].every(entries => {
		const pane = uniqueSnapshotEntry(entries, "pane_id", identity.paneId);
		if (!pane || pane.agent !== "pi" || pane.workspace_id !== identity.workspaceId || pane.tab_id !== identity.tabId
			|| uniqueSnapshotEntry(entries, "terminal_id", identity.terminalId) !== pane) return false;
		const matches = (entries as Record<string, unknown>[]).filter(entry => {
			const ref = entry?.agent_session as Record<string, unknown> | undefined;
			return ref?.kind === (file ? "path" : "id") && ref.value === (file ?? identity.sessionId);
		});
		const session = pane.agent_session as Record<string, unknown> | undefined;
		return matches.length === 1 && matches[0] === pane && session?.source === "herdr:pi" && session.agent === "pi";
	});
}

export function windowsHerdrMarker(socket: string): string {
	const stat = fs.lstatSync(socket);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64) throw new Error("Invalid Herdr server marker.");
	const marker = fs.readFileSync(socket, "utf8");
	if (!/^[1-9]\d{0,9}:[1-9]\d{0,24}$/u.test(marker)) throw new Error("Invalid Herdr server marker.");
	return marker;
}

export async function verifyWindowsControl(socket: string, marker: string, parent?: { pid: number; observedAt: number }): Promise<void> {
	await checkSecurity({ pipe: socket, pid: Number(marker.split(":")[0]), control: true, markerTime: marker.split(":")[1], parentPid: parent?.pid, observedAt: parent?.observedAt });
	if (windowsHerdrMarker(socket) !== marker) throw new Error("Herdr server was replaced.");
}

function privateDirs(runId: string) {
	const dir = herdrPiRunDir(getAgentDir(), runId), root = path.dirname(dir), base = path.dirname(root);
	if (!/^[A-Za-z]:\\/u.test(dir) || fs.realpathSync.native(getAgentDir()).toLowerCase() !== path.resolve(getAgentDir()).toLowerCase()) throw new Error("Invalid Windows agent directory.");
	if (fs.existsSync(base) && (fs.lstatSync(base).isSymbolicLink() || fs.realpathSync.native(base).toLowerCase() !== base.toLowerCase())) throw new Error("Invalid Windows placement directory.");
	return [path.join(base, "herdr-allocation-locks"), path.join(base, "herdr-run-journal"), root, dir];
}

export async function createWindowsRuntime(runId: string): Promise<string> {
	const dirs = privateDirs(runId), dir = dirs.at(-1)!;
	if (fs.existsSync(dir)) throw new Error("Windows bridge runtime already exists.");
	await checkSecurity({ dirs, create: true });
	const pipe = `pi-subagents-${runId}-${randomBytes(24).toString("hex")}`;
	fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ runId, pipe, secret: randomBytes(32).toString("hex") }), { flag: "wx" });
	return dir;
}

export function windowsBridgePath(dir: string, runId: string): string {
	if (dir !== herdrPiRunDir(getAgentDir(), runId)) throw new Error("Windows bridge runtime mismatch.");
	const owner = readWindowsRecord(dir, "owner.json");
	if (owner.runId !== runId || typeof owner.pipe !== "string" || !owner.pipe.startsWith(`pi-subagents-${runId}-`) || !/^[a-f0-9]{48}$/u.test(owner.pipe.slice(`pi-subagents-${runId}-`.length))) throw new Error("Windows bridge owner mismatch.");
	return `\\\\.\\pipe\\${owner.pipe}`;
}

/** Private, turn-specific proof. Never add these fields to the delivery receipt or machine result. */
export function taskRecoveryDigest(identity: HerdrRunIdentity, machine: PlacementMachineReference, receipt: object, git: HerdrRemoteGitStatus, launch: object): string {
	const file = identity.sessionFile;
	if (!file || !path.isAbsolute(file)) throw new Error("Missing recovery transcript.");
	const stat = fs.lstatSync(file);
	if (!stat.isFile() || stat.nlink !== 1 || !stat.size || fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase()) throw new Error("Missing or redirected recovery transcript.");
	const data = fs.readFileSync(file);
	const end = data.indexOf(10);
	if (end < 0 || !data.subarray(end + 1).toString("utf8").trim()) throw new Error("Incomplete recovery transcript.");
	const header = JSON.parse(data.subarray(0, end).toString("utf8"));
	if (header.type !== "session" || header.id !== identity.nativeSessionId || header.cwd !== identity.cwd) throw new Error("Recovery transcript identity changed.");
	return stableJsonDigest({ identity, machine, receipt, git, launch, transcript: createHash("sha256").update(data).digest("hex") });
}

export function readWindowsRecord(dir: string, file: "owner.json" | "manifest.json" | "launch.json" | "receipt.json" | "control.json" | "task-recovery.json"): Record<string, unknown> {
	const record = path.join(dir, file), stat = fs.lstatSync(record);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024 || fs.realpathSync.native(dir).toLowerCase() !== dir.toLowerCase()) throw new Error("Unsafe Windows bridge record.");
	return JSON.parse(fs.readFileSync(record, "utf8"));
}

export function windowsBridgeSecret(dir: string, runId: string): string {
	windowsBridgePath(dir, runId);
	const secret = readWindowsRecord(dir, "owner.json").secret;
	if (typeof secret !== "string" || !/^[0-9a-f]{64}$/u.test(secret)) throw new Error("Missing Windows bridge binding.");
	return secret;
}

/** Authenticate both ends on the actual transport, not just the preceding OS ownership probe. */
export function windowsBridgeProof(secret: string, runId: string, parent: unknown, child: unknown) {
	if (typeof parent !== "string" || typeof child !== "string" || !/^[a-f0-9]{64}$/u.test(parent) || !/^[a-f0-9]{64}$/u.test(child)) throw new Error("Invalid Windows bridge challenge.");
	const proof = (role: "parent" | "child") => createHmac("sha256", Buffer.from(secret, "hex")).update(`${role}:${runId}:${parent}:${child}`).digest("hex");
	return {
		proof,
		matches(role: "parent" | "child", value: unknown) {
			return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value) && timingSafeEqual(Buffer.from(value, "hex"), Buffer.from(proof(role), "hex"));
		},
	};
}

export async function verifyWindowsBridge(runId: string, socketPath: string, pid: number, protect = false) {
	const dirs = privateDirs(runId);
	if (windowsBridgePath(dirs.at(-1)!, runId) !== socketPath || !Number.isSafeInteger(pid) || pid <= 0) throw new Error("Windows bridge channel mismatch.");
	const dir = dirs.at(-1)!;
	const files = [path.join(dir, "owner.json")];
	if (!protect) files.push(path.join(dir, "manifest.json"));
	if (fs.existsSync(path.join(dir, "launch.json"))) files.push(path.join(dir, "launch.json"));
	await checkSecurity({ dirs, files, pipe: socketPath.slice("\\\\.\\pipe\\".length), pid, protect });
}
