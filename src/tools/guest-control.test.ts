import { describe, it, expect, vi, beforeEach } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

vi.mock("../vbox.js", async (original) => ({
  ...(await original<typeof import("../vbox.js")>()),
  vboxManage: vi.fn(),
  vboxManageResult: vi.fn(),
}));

import { vboxManage, vboxManageResult } from "../vbox.js";
import { registerGuestControlTools, guestExecOutcome, withCredentials } from "./guest-control.js";

const mockVboxManage = vi.mocked(vboxManage);
const mockRun = vi.mocked(vboxManageResult);

let toolHandlers: Map<string, Function>;

beforeEach(() => {
  vi.clearAllMocks();
  const server = new McpServer({ name: "test", version: "1.0.0" }, { capabilities: { tools: {} } });
  toolHandlers = new Map();
  // @ts-ignore
  server.tool = (...args: unknown[]) => {
    toolHandlers.set(args[0] as string, args[args.length - 1] as Function);
  };
  registerGuestControlTools(server);
});

function callTool(name: string, params: Record<string, unknown> = {}) {
  const handler = toolHandlers.get(name);
  if (!handler) throw new Error(`Tool ${name} not registered`);
  return handler(params);
}

const ran = (exitCode: number, stdout = "", stderr = "") => ({ exitCode, stdout, stderr });
const passwordFileOf = (args: string[]) => args[args.indexOf("--passwordfile") + 1];

describe("vm_guest_exec", () => {
  it("executes command with args", async () => {
    mockRun.mockResolvedValue(ran(0, "Hello World\n"));
    const result = await callTool("vm_guest_exec", {
      vm: "TestVM",
      executable: "C:\\WINDOWS\\system32\\cmd.exe",
      args: ["/c", "echo", "Hello"],
      username: "admin",
      password: "pass123",
      timeoutMs: 30000,
    });
    expect(result.content[0].text).toBe("Hello World\n");
    expect(result.isError).toBeUndefined();

    const call = mockRun.mock.calls[0];
    expect(call.slice(0, 5)).toEqual(["guestcontrol", "TestVM", "run", "--exe", "C:\\WINDOWS\\system32\\cmd.exe"]);
    expect(call).toContain("--username");
    expect(call).toContain("admin");
    expect(call.slice(-4)).toEqual(["--", "/c", "echo", "Hello"]);
  });

  it("never puts the password on the command line", async () => {
    let inFile = "";
    mockRun.mockImplementation(async (...args: string[]) => {
      inFile = readFileSync(passwordFileOf(args), "utf8");
      return ran(0, "ok");
    });
    await callTool("vm_guest_exec", {
      vm: "TestVM", executable: "/bin/true", args: [], username: "user", password: "hunter2", timeoutMs: 5000,
    });
    const call = mockRun.mock.calls[0];
    expect(call).not.toContain("--password");
    expect(call).not.toContain("hunter2");
    expect(inFile).toBe("hunter2");
    expect(existsSync(passwordFileOf(call))).toBe(false);
  });

  it("passes no password at all when it is empty", async () => {
    mockRun.mockResolvedValue(ran(0, "output"));
    await callTool("vm_guest_exec", {
      vm: "TestVM", executable: "/bin/ls", args: [], username: "user", password: "", timeoutMs: 30000,
    });
    const call = mockRun.mock.calls[0];
    expect(call).not.toContain("--password");
    expect(call).not.toContain("--passwordfile");
  });

  it("handles no output", async () => {
    mockRun.mockResolvedValue(ran(0));
    const result = await callTool("vm_guest_exec", {
      vm: "TestVM", executable: "/bin/true", args: [], username: "user", password: "p", timeoutMs: 5000,
    });
    expect(result.content[0].text).toBe("(no output)");
  });

  it("reports a VBoxManage that could not be run", async () => {
    mockRun.mockRejectedValue(new Error("spawn VBoxManage ENOENT"));
    const result = await callTool("vm_guest_exec", {
      vm: "TestVM", executable: "/bin/ls", args: [], username: "user", password: "p", timeoutMs: 5000,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Guest exec failed: spawn VBoxManage ENOENT");
  });

  it("does not pass -- when args is empty", async () => {
    mockRun.mockResolvedValue(ran(0, "ok"));
    await callTool("vm_guest_exec", {
      vm: "TestVM", executable: "/bin/true", args: [], username: "user", password: "p", timeoutMs: 5000,
    });
    expect(mockRun.mock.calls[0]).not.toContain("--");
  });

  it("returns the exit code and both streams of a command that failed", async () => {
    mockRun.mockResolvedValue(ran(35, "compiling main.c\n", "main.c:3: error: expected ';'\n"));
    const result = await callTool("vm_guest_exec", {
      vm: "TestVM", executable: "/usr/bin/make", args: [], username: "user", password: "p", timeoutMs: 5000,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Exit code: 3\nstdout:\ncompiling main.c\nstderr:\nmain.c:3: error: expected ';'");
  });
});

// The exit codes are what VBoxManage 7.2.0 returned for `cmd /c exit N` in a
// Windows 10 guest: 33 for 1, 35 for 3, 65 for 33, 126 for 94 and everything
// above it, 20 for a command that outlived --timeout.
describe("guestExecOutcome", () => {
  it("keeps plain stdout for a command that succeeded", () => {
    expect(guestExecOutcome(ran(0, "Linux\n"), 1000)).toEqual({ text: "Linux\n", isError: false });
  });

  it("shows stderr of a command that succeeded but wrote to it", () => {
    expect(guestExecOutcome(ran(0, "out\n", "warning\n"), 1000)).toEqual({
      text: "Exit code: 0\nstdout:\nout\nstderr:\nwarning",
      isError: false,
    });
  });

  it.each([[33, 1], [35, 3], [65, 33], [125, 93]])("reads VBoxManage exit %i as guest exit %i", (vbox, guest) => {
    expect(guestExecOutcome(ran(vbox), 1000)).toEqual({ text: `Exit code: ${guest}`, isError: true });
  });

  it("says what it cannot know about a high exit code", () => {
    const { text, isError } = guestExecOutcome(ran(126, "partial\n"), 1000);
    expect(isError).toBe(true);
    expect(text).toBe("Exit code: 94 or higher (VirtualBox does not pass on which)\nstdout:\npartial");
  });

  it("keeps what a command printed before it timed out", () => {
    const { text, isError } = guestExecOutcome(ran(20, "before\n"), 3000);
    expect(isError).toBe(true);
    expect(text).toBe("Guest exec timed out: the command was still running after 3000 ms.\nstdout:\nbefore");
  });

  it("reports VBoxManage's own failure with its error code", () => {
    const stderr = "VBoxManage: error: The specified user was not able to logon on guest\n" +
      "VBoxManage: error: Details: code VBOX_E_IPRT_ERROR (0x80bb0005), component GuestSessionWrap\n";
    const { text, isError } = guestExecOutcome(ran(1, "", stderr), 1000);
    expect(isError).toBe(true);
    expect(text).toMatch(/^Guest exec failed: \[VBOX_E_IPRT_ERROR\] VBoxManage guestcontrol failed: VBoxManage: error: The specified user/);
  });

  it("has something to say when VBoxManage fails silently", () => {
    expect(guestExecOutcome(ran(2), 1000).text).toBe(
      "Guest exec failed: [UNKNOWN] VBoxManage guestcontrol failed: VBoxManage exit code 2, no explanation",
    );
  });

  // What VirtualBox 7.2.22 on a Linux host writes for a command whose output
  // it cannot open: nothing on stdout, these two lines on stderr, exit code 0.
  const noHandles =
    "VBoxManage: warning: Error getting stdout handle: VERR_NOT_IMPLEMENTED\n" +
    "VBoxManage: warning: Error getting stderr handle: VERR_NOT_IMPLEMENTED\n";

  it("explains an output VirtualBox could not read, and what to do instead", () => {
    const { text, isError } = guestExecOutcome(ran(0, "", noHandles), 1000);
    expect(isError).toBe(false);
    expect(text).toMatch(/^Exit code: 0\nNote: VirtualBox could not read this command's output on this host\./);
    expect(text).toContain("vm_guest_copy_from");
    expect(text).not.toContain("stderr:");
    expect(text).not.toContain("VERR_NOT_IMPLEMENTED");
  });

  it("says so once for a failing command too, after its exit code", () => {
    const { text, isError } = guestExecOutcome(ran(35, "", noHandles), 1000);
    expect(isError).toBe(true);
    expect(text.split("\n")[0]).toBe("Exit code: 3");
    expect(text.match(/Note: /g)).toHaveLength(1);
  });

  it("keeps the program's stderr apart from VBoxManage's warnings", () => {
    const stderr = "VBoxManage.exe: warning: something else\r\nreal error\n".replace("\r\n", "\n");
    expect(guestExecOutcome(ran(33, "", stderr), 1000).text).toBe(
      "Exit code: 1\nstderr:\nreal error\nVBoxManage warning: something else",
    );
  });
});

describe("withCredentials", () => {
  it("removes the password file when the command fails too", async () => {
    let file = "";
    await expect(withCredentials("u", "secret", async (args) => {
      file = passwordFileOf(args);
      expect(readFileSync(file, "utf8")).toBe("secret");
      throw new Error("no session");
    })).rejects.toThrow("no session");
    expect(existsSync(file)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("makes the file readable by its owner only", async () => {
    const { statSync } = await import("node:fs");
    await withCredentials("u", "secret", async (args) => {
      expect(statSync(passwordFileOf(args)).mode & 0o077).toBe(0);
    });
  });
});

describe("vm_guest_copy_to", () => {
  it("copies file from host to guest", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_guest_copy_to", {
      vm: "TestVM", hostPath: "C:\\file.txt", guestPath: "C:\\dest\\",
      username: "admin", password: "pass",
    });
    const call = mockVboxManage.mock.calls[0] as string[];
    expect(call.slice(0, 7)).toEqual([
      "guestcontrol", "TestVM", "copyto",
      "--target-directory", "C:\\dest\\",
      "--username", "admin",
    ]);
    expect(call[7]).toBe("--passwordfile");
    expect(call[9]).toBe("C:\\file.txt");
    expect(call).not.toContain("pass");
    expect(result.content[0].text).toContain("Copied");
  });
});

describe("vm_guest_copy_from", () => {
  it("copies file from guest to host", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_guest_copy_from", {
      vm: "TestVM", guestPath: "C:\\file.txt", hostPath: "D:\\dest\\",
      username: "admin", password: "pass",
    });
    const call = mockVboxManage.mock.calls[0] as string[];
    expect(call.slice(0, 7)).toEqual([
      "guestcontrol", "TestVM", "copyfrom",
      "--target-directory", "D:\\dest\\",
      "--username", "admin",
    ]);
    expect(call[7]).toBe("--passwordfile");
    expect(call[9]).toBe("C:\\file.txt");
    expect(call).not.toContain("pass");
    expect(result.content[0].text).toContain("Copied");
  });
});

// VirtualBox 7 treats a destination as a directory only when it ends in a
// separator, and refuses an existing directory named without one.
describe("copy destinations on VirtualBox 7", () => {
  const isDirectory = (dest: string) =>
    new Error(`VBoxManage guestcontrol failed: VBoxManage: error: Destination "${dest}" on the guest already exists and is a directory`);
  const target = (call: number) => {
    const args = mockVboxManage.mock.calls[call] as string[];
    return args[args.indexOf("--target-directory") + 1];
  };
  const creds = { username: "u", password: "p" };

  it("retries a guest directory with a trailing slash", async () => {
    mockVboxManage.mockRejectedValueOnce(isDirectory("/tmp")).mockResolvedValueOnce("");
    const result = await callTool("vm_guest_copy_to", { vm: "VM", hostPath: "/h/f.bin", guestPath: "/tmp", ...creds });
    expect(mockVboxManage).toHaveBeenCalledTimes(2);
    expect(target(0)).toBe("/tmp");
    expect(target(1)).toBe("/tmp/");
    expect(result.content[0].text).toContain('guest:"/tmp/"');
  });

  it("uses a backslash for a Windows guest directory", async () => {
    mockVboxManage.mockRejectedValueOnce(isDirectory("C:\\Temp")).mockResolvedValueOnce("");
    await callTool("vm_guest_copy_to", { vm: "VM", hostPath: "/h/f.bin", guestPath: "C:\\Temp", ...creds });
    expect(target(1)).toBe("C:\\Temp\\");
  });

  it("retries a host directory the same way", async () => {
    mockVboxManage.mockRejectedValueOnce(isDirectory("/home/me/out")).mockResolvedValueOnce("");
    const result = await callTool("vm_guest_copy_from", { vm: "VM", guestPath: "/tmp/f.bin", hostPath: "/home/me/out", ...creds });
    expect(target(1)).toBe("/home/me/out/");
    expect(result.content[0].text).toContain('"/home/me/out/"');
  });

  it("copies to a file name in one call", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_guest_copy_to", { vm: "VM", hostPath: "/h/f.bin", guestPath: "/tmp/renamed.bin", ...creds });
    expect(mockVboxManage).toHaveBeenCalledTimes(1);
    expect(target(0)).toBe("/tmp/renamed.bin");
  });

  it("does not retry a destination that already ends in a separator", async () => {
    mockVboxManage.mockRejectedValue(isDirectory("/tmp/"));
    await expect(callTool("vm_guest_copy_to", { vm: "VM", hostPath: "/h/f.bin", guestPath: "/tmp/", ...creds })).rejects.toThrow("is a directory");
    expect(mockVboxManage).toHaveBeenCalledTimes(1);
  });

  it("does not retry any other failure", async () => {
    mockVboxManage.mockRejectedValue(new Error("VBoxManage guestcontrol failed: The specified user was not able to logon on guest"));
    await expect(callTool("vm_guest_copy_from", { vm: "VM", guestPath: "/tmp/f", hostPath: "/out", ...creds })).rejects.toThrow("not able to logon");
    expect(mockVboxManage).toHaveBeenCalledTimes(1);
  });
});
