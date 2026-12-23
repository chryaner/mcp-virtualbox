import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vboxManage, vboxManageResult, formatError, VBoxError, type VBoxResult } from "../vbox.js";

// Hands VBoxManage a guest account's password in a file only this user can
// read, which is removed again afterwards: on the command line it is visible
// to every process on the host for as long as the command runs, and it would
// be in this server's debug log.
export async function withPasswordFile<T>(password: string, run: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "mcp-virtualbox-"));
  try {
    const file = join(dir, "password");
    await writeFile(file, password, { mode: 0o600 });
    return await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Runs a guest control command with the guest account's credentials.
export function withCredentials<T>(
  username: string,
  password: string,
  run: (credentialArgs: string[]) => Promise<T>,
): Promise<T> {
  if (!password) return run(["--username", username]);
  return withPasswordFile(password, (file) => run(["--username", username, "--passwordfile", file]));
}

// VirtualBox 7 takes a copy destination as a directory only when it ends in a
// path separator. Anything else is the name of the file to write, and naming
// a directory that exists that way is an error ("already exists and is a
// directory") rather than a copy into it, which is what earlier versions did
// and what a caller means. So that one error is answered by trying again with
// the separator added. Returns the destination that worked.
async function copyToDestination(dest: string, copy: (target: string) => Promise<unknown>): Promise<string> {
  try {
    await copy(dest);
    return dest;
  } catch (e) {
    if (/[/\\]$/.test(dest) || !/already exists and is a directory/i.test(formatError(e))) throw e;
    const asDirectory = dest + (dest.includes("\\") && !dest.includes("/") ? "\\" : "/");
    await copy(asDirectory);
    return asDirectory;
  }
}

// How `VBoxManage guestcontrol run` reports the way the guest program ended,
// as measured on VirtualBox 7.2: a program that exits with code N from 1 to
// 93 makes VBoxManage exit with 32 + N; anything higher arrives as 126; a
// program still running at the timeout is 20. 1 is VBoxManage's own failure
// (no session, no such program, a wrong password), explained on stderr.
const GUEST_EXIT_BASE = 32;
const GUEST_EXIT_CLAMPED = 126;
const GUEST_EXIT_TIMEOUT = 20;

// VBoxManage writes its own warnings to the stderr the guest program's stderr
// arrives on. One of them explains an output that is missing: on some hosts
// (seen with VirtualBox 7.2.22 on Linux) it cannot open the guest program's
// output at all, says so in a warning, and exits with the program's code.
const VBOX_WARNING = /^VBoxManage(?:\.exe)?: warning: (.*)$/;
const NO_OUTPUT_HANDLE = /Error getting std(?:out|err) handle/;
const NO_OUTPUT_NOTE =
  "Note: VirtualBox could not read this command's output on this host. The command itself ran. " +
  "To see its output, redirect it to a file in the guest and fetch that with vm_guest_copy_from, or use vm_exec_ssh.";

function splitWarnings(stderr: string): { programStderr: string; notes: string[] } {
  const program: string[] = [];
  const notes: string[] = [];
  let outputLost = false;
  for (const line of stderr.split("\n")) {
    const warning = line.match(VBOX_WARNING);
    if (!warning) program.push(line);
    else if (NO_OUTPUT_HANDLE.test(warning[1])) outputLost = true;
    else notes.push(`VBoxManage warning: ${warning[1]}`);
  }
  if (outputLost) notes.unshift(NO_OUTPUT_NOTE);
  return { programStderr: program.join("\n"), notes };
}

function withStreams(headline: string, stdout: string, stderr: string, notes: string[]): string {
  return [
    headline,
    stdout.trim() ? `stdout:\n${stdout.trimEnd()}` : "",
    stderr.trim() ? `stderr:\n${stderr.trimEnd()}` : "",
    ...notes,
  ].filter(Boolean).join("\n");
}

// What vm_guest_exec answers for one finished `guestcontrol run`. A program
// that fails has usually said why on stdout, so both streams are always kept.
export function guestExecOutcome(result: VBoxResult, timeoutMs: number): { text: string; isError: boolean } {
  const { exitCode, stdout } = result;
  const { programStderr: stderr, notes } = splitWarnings(result.stderr);
  if (exitCode === 0) {
    if (!stderr.trim() && notes.length === 0) return { text: stdout || "(no output)", isError: false };
    return { text: withStreams("Exit code: 0", stdout, stderr, notes), isError: false };
  }
  if (exitCode > GUEST_EXIT_BASE && exitCode < GUEST_EXIT_CLAMPED) {
    return { text: withStreams(`Exit code: ${exitCode - GUEST_EXIT_BASE}`, stdout, stderr, notes), isError: true };
  }
  if (exitCode === GUEST_EXIT_CLAMPED) {
    const least = GUEST_EXIT_CLAMPED - GUEST_EXIT_BASE;
    return {
      text: withStreams(`Exit code: ${least} or higher (VirtualBox does not pass on which)`, stdout, stderr, notes),
      isError: true,
    };
  }
  if (exitCode === GUEST_EXIT_TIMEOUT) {
    return {
      text: withStreams(`Guest exec timed out: the command was still running after ${timeoutMs} ms.`, stdout, stderr, notes),
      isError: true,
    };
  }
  // VBoxManage itself failed, and stderr is its explanation, not the program's.
  const said = stderr.trim() || `VBoxManage exit code ${exitCode}, no explanation`;
  const failure = formatError(new VBoxError("guestcontrol", stderr, `VBoxManage guestcontrol failed: ${said}`));
  return {
    text: [`Guest exec failed: ${failure}`, stdout.trim() ? `stdout:\n${stdout.trimEnd()}` : ""].filter(Boolean).join("\n"),
    isError: true,
  };
}

export function registerGuestControlTools(server: McpServer) {
  server.tool(
    "vm_guest_exec",
    "Execute a command inside the guest via Guest Additions (no network required). Guest Additions must be installed and running. Returns the command's output; when the command exits with a non-zero code, the code and both stdout and stderr.",
    {
      vm: z.string().describe("VM name or UUID"),
      executable: z.string().describe("Path to executable inside guest. For Windows commands, use C:\\WINDOWS\\system32\\cmd.exe with args [\"/c\", \"command\", \"arg1\", \"arg2\"]"),
      args: z.array(z.string()).default([]).describe("Command arguments. IMPORTANT: Each argument must be a SEPARATE array element. Do NOT combine command+args into one string. Example: [\"/c\", \"dir\", \"C:\\\\\"] not [\"/c\", \"dir C:\\\\\"). Also: VBoxManage guestcontrol breaks arguments containing spaces - avoid paths with spaces in args. For complex commands, use vm_guest_copy_to to write a .bat/.sh script, then execute it."),
      username: z.string().describe("Guest OS username"),
      password: z.string().default("").describe("Guest OS password. IMPORTANT: Windows accounts with BLANK passwords CANNOT use guestcontrol - you must set a password first (use vision loop: Win+R → cmd → 'net user <name> <pass>')"),
      timeoutMs: z.number().default(30000).describe("Timeout in ms"),
    },
    { title: "Run a command in the guest", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, executable, args, username, password, timeoutMs }) => {
      try {
        const result = await withCredentials(username, password, (credentialArgs) => {
          const vboxArgs = [
            "guestcontrol", vm, "run",
            "--exe", executable,
            ...credentialArgs,
            "--wait-stdout", "--wait-stderr",
            "--timeout", String(timeoutMs),
          ];
          if (args.length > 0) vboxArgs.push("--", ...args);
          return vboxManageResult(...vboxArgs);
        });
        const { text, isError } = guestExecOutcome(result, timeoutMs);
        return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
      } catch (e) {
        return { content: [{ type: "text", text: `Guest exec failed: ${formatError(e)}` }], isError: true };
      }
    },
  );

  server.tool(
    "vm_guest_copy_to",
    "Copy a file from host to guest via Guest Additions",
    {
      vm: z.string().describe("VM name or UUID"),
      hostPath: z.string().describe("File on the host to copy"),
      guestPath: z.string().describe("Destination in the guest: a directory that exists (the file keeps its name), or the full path of the file to write. The directory it goes into must already exist."),
      username: z.string().describe("Guest OS username"),
      password: z.string().default("").describe("Guest OS password"),
    },
    { title: "Copy a file into the guest", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async ({ vm, hostPath, guestPath, username, password }) => {
      const dest = await withCredentials(username, password, (credentialArgs) =>
        copyToDestination(guestPath, (target) => vboxManage(
          "guestcontrol", vm, "copyto",
          "--target-directory", target,
          ...credentialArgs,
          hostPath,
        )));
      return { content: [{ type: "text", text: `Copied "${hostPath}" → guest:"${dest}"` }] };
    },
  );

  server.tool(
    "vm_guest_copy_from",
    "Copy a file from guest to host via Guest Additions",
    {
      vm: z.string().describe("VM name or UUID"),
      guestPath: z.string().describe("File in the guest to copy"),
      hostPath: z.string().describe("Destination on the host: a directory that exists (the file keeps its name), or the full path of the file to write. The directory it goes into must already exist."),
      username: z.string().describe("Guest OS username"),
      password: z.string().default("").describe("Guest OS password"),
    },
    { title: "Copy a file out of the guest", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async ({ vm, guestPath, hostPath, username, password }) => {
      const dest = await withCredentials(username, password, (credentialArgs) =>
        copyToDestination(hostPath, (target) => vboxManage(
          "guestcontrol", vm, "copyfrom",
          "--target-directory", target,
          ...credentialArgs,
          guestPath,
        )));
      return { content: [{ type: "text", text: `Copied guest:"${guestPath}" → "${dest}"` }] };
    },
  );
}
