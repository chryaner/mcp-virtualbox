import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// Mock vbox module
vi.mock("../vbox.js", async (original) => ({
  ...(await original<typeof import("../vbox.js")>()),
  vboxManage: vi.fn(),
  vboxManageResult: vi.fn(),
  parseVMList: vi.fn(),
  parseMachineReadable: vi.fn(),
}));

import { vboxManage, vboxManageResult, parseVMList, parseMachineReadable } from "../vbox.js";
import { registerLifecycleTools } from "./lifecycle.js";

const mockVboxManage = vi.mocked(vboxManage);
const mockRun = vi.mocked(vboxManageResult);
const mockParseVMList = vi.mocked(parseVMList);
const mockParseMachineReadable = vi.mocked(parseMachineReadable);
const { parseMachineReadable: parseForReal } = await vi.importActual<typeof import("../vbox.js")>("../vbox.js");

let server: McpServer;
let toolHandlers: Map<string, Function>;

beforeEach(() => {
  vi.clearAllMocks();
  server = new McpServer({ name: "test", version: "1.0.0" }, { capabilities: { tools: {} } });
  toolHandlers = new Map();
  const origTool = server.tool.bind(server);
  // @ts-ignore
  server.tool = (...args: unknown[]) => {
    const toolName = args[0] as string;
    const handler = args[args.length - 1] as Function;
    toolHandlers.set(toolName, handler);
  };
  registerLifecycleTools(server);
});

function callTool(name: string, params: Record<string, unknown> = {}) {
  const handler = toolHandlers.get(name);
  if (!handler) throw new Error(`Tool ${name} not registered`);
  return handler(params);
}

describe("vm_list", () => {
  it("reports each VM's own state, in list order", async () => {
    const states: Record<string, string> = { u1: "running", u2: "poweroff", u3: "paused", u4: "saved", u5: "aborted" };
    const vms = Object.keys(states).map((uuid, i) => ({ name: `VM${i + 1}`, uuid }));
    mockParseVMList.mockReturnValue(vms);
    mockVboxManage.mockImplementation(async (...args: string[]) => {
      if (args[0] === "list") return "listing";
      // The later a VM is in the list, the sooner it answers.
      await new Promise(r => setTimeout(r, 5 * (5 - vms.findIndex(v => v.uuid === args[1]))));
      return args[1];
    });
    mockParseMachineReadable.mockImplementation((uuid: string) => ({ VMState: states[uuid] }));

    const result = await callTool("vm_list");
    expect(JSON.parse(result.content[0].text)).toEqual(vms.map(vm => ({ ...vm, state: states[vm.uuid] })));
    expect(mockVboxManage).toHaveBeenCalledWith("list", "vms");
    expect(mockVboxManage).not.toHaveBeenCalledWith("list", "runningvms");
    expect(mockVboxManage).toHaveBeenCalledWith("showvminfo", "u3", "--machinereadable");
  });

  it("lists a VM whose settings cannot be read as inaccessible", async () => {
    mockParseVMList.mockReturnValue([{ name: "<inaccessible>", uuid: "u1" }, { name: "VM2", uuid: "u2" }]);
    mockVboxManage.mockImplementation(async (...args: string[]) => {
      if (args[1] === "u1") throw new Error("VBOX_E_FILE_ERROR");
      return "";
    });
    mockParseMachineReadable.mockReturnValue({ VMState: "poweroff" });

    const result = await callTool("vm_list");
    expect(JSON.parse(result.content[0].text).map((v: { state: string }) => v.state)).toEqual(["inaccessible", "poweroff"]);
  });

  it("asks about no more than 8 VMs at a time", async () => {
    mockParseVMList.mockReturnValue(Array.from({ length: 30 }, (_, i) => ({ name: `VM${i}`, uuid: `u${i}` })));
    mockParseMachineReadable.mockReturnValue({ VMState: "poweroff" });
    let inFlight = 0;
    let most = 0;
    mockVboxManage.mockImplementation(async (...args: string[]) => {
      if (args[0] === "list") return "";
      most = Math.max(most, ++inFlight);
      await new Promise(r => setTimeout(r, 2));
      inFlight--;
      return "";
    });

    const result = await callTool("vm_list");
    expect(JSON.parse(result.content[0].text)).toHaveLength(30);
    expect(most).toBe(8);
  });

  it("returns empty array when no VMs", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseVMList.mockReturnValue([]);

    const result = await callTool("vm_list");
    expect(JSON.parse(result.content[0].text)).toEqual([]);
  });
});

describe("vm_info", () => {
  it("returns parsed VM info", async () => {
    mockVboxManage.mockResolvedValue('name="TestVM"\nmemory=4096\n');
    mockParseMachineReadable.mockReturnValue({ name: "TestVM", memory: "4096" });

    const result = await callTool("vm_info", { vm: "TestVM" });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual({ name: "TestVM", memory: "4096" });
  });
});

describe("vm_create", () => {
  it("creates legacy OS VM with IDE controller", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable.mockReturnValue({ CfgFile: "D:\\TestXP\\TestXP.vbox" });

    const result = await callTool("vm_create", { name: "TestXP", osTypeId: "WindowsXP" });
    expect(result.content[0].text).toContain("IDE only (legacy OS");
    expect(result.content[0].text).toContain("RAM: 512MB");

    // Verify IDE controller was created (not SATA)
    const calls = mockVboxManage.mock.calls.map(c => c.join(" "));
    expect(calls.some(c => c.includes("storagectl") && c.includes("IDE") && c.includes("--add") && c.includes("ide"))).toBe(true);
    expect(calls.some(c => c.includes("SATA"))).toBe(false);
  });

  it("creates modern OS VM with SATA + IDE controllers", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable.mockReturnValue({ CfgFile: "D:\\Win10\\Win10.vbox" });

    const result = await callTool("vm_create", { name: "Win10", osTypeId: "Windows10_64" });
    expect(result.content[0].text).toContain("SATA for HDD");
    expect(result.content[0].text).toContain("RAM: 4096MB");

    const calls = mockVboxManage.mock.calls.map(c => c.join(" "));
    expect(calls.some(c => c.includes("SATA") && c.includes("IntelAhci"))).toBe(true);
  });

  it("uses custom memory/cpu/disk when provided", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable.mockReturnValue({ CfgFile: "D:\\VM\\VM.vbox" });

    const result = await callTool("vm_create", {
      name: "Custom", osTypeId: "Ubuntu_64", memoryMB: 8192, cpus: 4, diskSizeMB: 100000,
    });
    expect(result.content[0].text).toContain("RAM: 8192MB");
    expect(result.content[0].text).toContain("CPUs: 4");
    expect(result.content[0].text).toContain("Disk: 100000MB");
  });

  it("uses basedir when provided", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable.mockReturnValue({ CfgFile: "E:\\VMs\\Test\\Test.vbox" });

    await callTool("vm_create", { name: "Test", osTypeId: "Ubuntu_64", basedir: "E:\\VMs" });
    const createCall = mockVboxManage.mock.calls.find(c => c[0] === "createvm");
    expect(createCall).toContain("--basefolder");
    expect(createCall).toContain("E:\\VMs");
  });

  it("applies correct defaults for DOS", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable.mockReturnValue({ CfgFile: "D:\\DOS\\DOS.vbox" });

    const result = await callTool("vm_create", { name: "DOS", osTypeId: "DOS" });
    expect(result.content[0].text).toContain("RAM: 64MB");
    expect(result.content[0].text).toContain("Disk: 2000MB");
  });
});

describe("vm_clone", () => {
  it("makes a full clone and returns the UUID it gave it", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable.mockReturnValue({ VMState: "poweroff" });
    const result = await callTool("vm_clone", { vm: "Source", name: "Copy", linked: false, keepMacs: false });
    const answer = JSON.parse(result.content[0].text);
    expect(answer.name).toBe("Copy");
    expect(answer.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(mockVboxManage).toHaveBeenLastCalledWith("clonevm", "Source", "--name", "Copy", "--uuid", answer.uuid, "--register");
  });

  it("makes a linked clone of a snapshot, whatever the VM's state, with the same MAC addresses when asked", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_clone", { vm: "Source", name: "Copy", snapshotName: "base", linked: true, keepMacs: true });
    expect(mockVboxManage).toHaveBeenCalledTimes(1);
    expect(mockVboxManage.mock.calls[0].slice(-4)).toEqual(["--snapshot", "base", "--options", "link,keepallmacs"]);
  });

  it("refuses a linked clone without a snapshot, and says what it needs", async () => {
    const result = await callTool("vm_clone", { vm: "Source", name: "Copy", linked: true, keepMacs: false });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("pass snapshotName");
    expect(mockVboxManage).not.toHaveBeenCalled();
  });

  it.each(["running", "paused"])("refuses to clone a %s VM as it is, and says what to do", async (state) => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable.mockReturnValue({ VMState: state });
    const result = await callTool("vm_clone", { vm: "Source", name: "Copy", linked: false, keepMacs: false });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`is ${state}: only a snapshot of it can be cloned`);
    expect(mockVboxManage.mock.calls).toEqual([["showvminfo", "Source", "--machinereadable"]]);
  });
});

describe("vm_import", () => {
  const old = { name: "Old", uuid: "u1" };

  it("returns the VMs that were not there before", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseVMList
      .mockReturnValueOnce([old])
      .mockReturnValueOnce([old, { name: "Appliance 1", uuid: "u2" }, { name: "Second", uuid: "u3" }]);
    const result = await callTool("vm_import", { path: "C:\\a.ova" });
    expect(mockVboxManage).toHaveBeenCalledWith("import", "C:\\a.ova");
    expect(JSON.parse(result.content[0].text)).toEqual([{ name: "Appliance 1", uuid: "u2" }, { name: "Second", uuid: "u3" }]);
  });

  it("gives name, CPUs and memory to the appliance's first VM", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseVMList.mockReturnValue([old]);
    await callTool("vm_import", { path: "/a.ovf", name: "New", cpus: 2, memoryMB: 1024 });
    expect(mockVboxManage).toHaveBeenCalledWith("import", "/a.ovf", "--vsys", "0", "--vmname", "New", "--cpus", "2", "--memory", "1024");
  });

  it("refuses a name that is taken, before importing anything", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseVMList.mockReturnValue([old]);
    const result = await callTool("vm_import", { path: "/a.ova", name: "Old" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('"Old" already exists');
    expect(mockVboxManage).toHaveBeenCalledTimes(1);
  });
});

describe("vm_iso_info", () => {
  const ran = (exitCode: number, stdout: string, stderr = "") => ({ exitCode, stdout, stderr });

  // The real parser, for the one call each test makes.
  beforeEach(() => {
    mockParseMachineReadable.mockImplementationOnce(parseForReal);
  });

  it("returns what VirtualBox found, with a Windows ISO's editions by their index", async () => {
    mockRun.mockResolvedValue(ran(0, [
      'OSTypeId="Windows2016_64"',
      'OSVersion="10.0.14393.0"',
      'OSFlavor="ServerStandardEval"',
      'OSLanguages="en-US"',
      'OSHints=""',
      'ImageIndex1="Windows Server 2016 Standard Evaluation (10.0.14393.0 / x64 / en-US)"',
      'ImageIndex2="Windows Server 2016 Standard Evaluation (Desktop Experience) (10.0.14393.0 / x64 / en-US)"',
      'IsInstallSupported="on"',
    ].join("\n")));
    const result = await callTool("vm_iso_info", { iso: "C:\\isos\\win2016.iso" });
    expect(mockRun).toHaveBeenCalledWith("unattended", "detect", "--iso=C:\\isos\\win2016.iso", "--machine-readable");
    expect(JSON.parse(result.content[0].text)).toEqual({
      osTypeId: "Windows2016_64",
      version: "10.0.14393.0",
      flavor: "ServerStandardEval",
      languages: "en-US",
      images: [
        { index: 1, name: "Windows Server 2016 Standard Evaluation (10.0.14393.0 / x64 / en-US)" },
        { index: 2, name: "Windows Server 2016 Standard Evaluation (Desktop Experience) (10.0.14393.0 / x64 / en-US)" },
      ],
      unattendedInstall: true,
    });
  });

  it("takes an ISO as identified when the command ends with an error all the same", async () => {
    mockRun.mockResolvedValue(ran(
      1,
      'OSTypeId="WindowsXP"\nOSVersion="sp3"\nOSFlavor=""\nOSLanguages="en-US"\nOSHints=""\nIsInstallSupported="on"\n',
      "VBoxManage: error: Code E_NOTIMPL (0x80004001) (extended info not available)\n",
    ));
    const result = await callTool("vm_iso_info", { iso: "/isos/xp.iso" });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ osTypeId: "WindowsXP", images: [], unattendedInstall: true });
  });

  it("is an error, with VirtualBox's reason, when it finds no operating system", async () => {
    mockRun.mockResolvedValue(ran(
      1,
      'OSTypeId=""\nOSVersion=""\nOSFlavor=""\nOSLanguages=""\nOSHints=""\nIsInstallSupported="off"\n',
      "VBoxManage: error: Failed to open '/isos/none.iso' (VERR_FILE_NOT_FOUND)\n",
    ));
    const result = await callTool("vm_iso_info", { iso: "/isos/none.iso" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('does not recognise an operating system on "/isos/none.iso"');
    expect(result.content[0].text).toContain("VERR_FILE_NOT_FOUND");
  });
});

describe("vm_unattended_install", () => {
  // What VBoxManage prints on success: the values it uses, the password among them.
  const started = [
    "VBoxManage: info: Preparing unattended installation of Windows2016_64 in machine 'Server' (u1).",
    "VBoxManage: info: Using values:",
    "                              user = admin",
    "                          password = hunter2",
    "                  detectedOSTypeId = Windows2016_64",
    "                 detectedOSVersion = 10.0.14393.0",
    "                  detectedImage[0] = #1: Windows Server 2016 Standard Evaluation (10.0.14393.0 / x64 / en-US)",
    "                 detectedImage[1]* = #2: Windows Server 2016 Standard Evaluation (Desktop Experience) (10.0.14393.0 / x64 / en-US)",
    "VBoxManage: info: VM 'Server' (u1) has been successfully started.",
  ].join("\n");
  const base = { vm: "Server", iso: "/isos/win2016.iso", username: "admin", password: "hunter2", installAdditions: true, headless: true, args: [] };
  const passwordFileOf = (call: string[]) => call.find(a => a.startsWith("--password-file="))!.slice("--password-file=".length);

  it("starts the installation, with the password in a file and never on the command line", async () => {
    let inFile = "";
    mockRun.mockImplementation(async (...call: string[]) => {
      inFile = readFileSync(passwordFileOf(call), "utf8");
      return { exitCode: 0, stdout: started, stderr: "" };
    });
    const result = await callTool("vm_unattended_install", base);
    const call = mockRun.mock.calls[0];
    expect(call.slice(0, 7)).toEqual([
      "unattended", "install", "Server", "--iso=/isos/win2016.iso", "--user=admin", "--install-additions", "--start-vm=headless",
    ]);
    expect(call).toHaveLength(8);
    expect(call.join(" ")).not.toContain("hunter2");
    expect(inFile).toBe("hunter2");
    expect(existsSync(passwordFileOf(call))).toBe(false);
    const text = result.content[0].text;
    expect(text).toContain('Unattended installation of Windows2016_64 10.0.14393.0 started on "Server".');
    expect(text).toContain("Image 2: Windows Server 2016 Standard Evaluation (Desktop Experience)");
    expect(text).toContain("vm_wait_for_guest_additions");
    expect(text).toContain("Then restart the guest once (vm_stop with method acpipowerbutton, vm_start)");
    expect(text).toContain('vm_guest_exec works as "admin"');
    expect(text).not.toContain("hunter2");
  });

  it("passes the host name, the edition, the key and any further option on", async () => {
    mockRun.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const result = await callTool("vm_unattended_install", {
      ...base, hostname: "srv.example.com", imageIndex: 2, productKey: "AAAAA-BBBBB", headless: false, installAdditions: false, args: ["--time-zone=Europe/Berlin"],
    });
    const call = mockRun.mock.calls[0];
    expect(call.slice(3, 10)).toEqual([
      "--iso=/isos/win2016.iso", "--user=admin", "--no-install-additions", "--start-vm=gui",
      "--hostname=srv.example.com", "--image-index=2", "--key=AAAAA-BBBBB",
    ]);
    expect(call[10]).toMatch(/^--password-file=/);
    expect(call.slice(11)).toEqual(["--time-zone=Europe/Berlin"]);
    expect(result.content[0].text).toContain('Unattended installation started on "Server".');
    expect(result.content[0].text).toContain("only the screen tells when it is finished");
  });

  it("asks for no restart of a guest that is not Windows", async () => {
    mockRun.mockResolvedValue({ exitCode: 0, stdout: "                  detectedOSTypeId = Debian_64\n", stderr: "" });
    const text = (await callTool("vm_unattended_install", base)).content[0].text;
    expect(text).toContain('Unattended installation of Debian_64 started on "Server".');
    expect(text).toContain('again while it times out. After that vm_guest_exec works as "admin"');
  });

  it("reports a failure in VirtualBox's words, and never its list of values", async () => {
    mockRun.mockResolvedValue({ exitCode: 1, stdout: started, stderr: "VBoxManage: error: Machine 'Server' is currently running\n" });
    const result = await callTool("vm_unattended_install", base);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Machine 'Server' is currently running");
    expect(result.content[0].text).not.toContain("hunter2");
  });
});

describe("vm_start", () => {
  it("starts VM headless by default", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_start", { vm: "TestVM", headless: true });
    expect(mockVboxManage).toHaveBeenCalledWith("startvm", "TestVM", "--type", "headless");
    expect(result.content[0].text).toContain("headless");
  });

  it("starts VM with GUI", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_start", { vm: "TestVM", headless: false });
    expect(mockVboxManage).toHaveBeenCalledWith("startvm", "TestVM", "--type", "gui");
  });
});

describe("vm_stop", () => {
  it("stops VM with poweroff by default", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable.mockReturnValue({ VMState: "poweroff" });
    const result = await callTool("vm_stop", { vm: "TestVM", method: "poweroff", timeoutMs: 60000 });
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "poweroff");
    expect(result.content[0].text).toBe('VM "TestVM" stopped (poweroff), state poweroff.');
    expect(result.isError).toBeUndefined();
  });

  it("waits for the guest to shut down, and for the VM to be let go of", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable
      .mockReturnValueOnce({ VMState: "running", SessionName: "headless" })
      .mockReturnValueOnce({ VMState: "stopping", SessionName: "headless" })
      .mockReturnValueOnce({ VMState: "poweroff", SessionName: "headless" })
      .mockReturnValue({ VMState: "poweroff" });
    const result = await callTool("vm_stop", { vm: "TestVM", method: "acpipowerbutton", timeoutMs: 60000 });
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "acpipowerbutton");
    expect(mockParseMachineReadable).toHaveBeenCalledTimes(4);
    expect(result.content[0].text).toContain("state poweroff");
  });

  it("takes saved as stopped after savestate", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable.mockReturnValue({ VMState: "saved" });
    const result = await callTool("vm_stop", { vm: "TestVM", method: "savestate", timeoutMs: 60000 });
    expect(result.content[0].text).toContain("state saved");
  });

  it("is an error when the guest ignores the power button", async () => {
    mockVboxManage.mockResolvedValue("");
    mockParseMachineReadable.mockReturnValue({ VMState: "running", SessionName: "headless" });
    const result = await callTool("vm_stop", { vm: "TestVM", method: "acpipowerbutton", timeoutMs: 20 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("still running 20 ms after acpipowerbutton");
    expect(result.content[0].text).toContain("method poweroff");
  });

  it("keeps waiting when a VM that is shutting down cannot be asked", async () => {
    let asked = 0;
    mockVboxManage.mockImplementation(async (...args: string[]) => {
      if (args[0] === "showvminfo" && ++asked === 1) {
        throw new Error("VBoxManage showvminfo failed: Failed to get a console object from the direct session");
      }
      return "";
    });
    mockParseMachineReadable.mockReturnValue({ VMState: "poweroff" });
    const result = await callTool("vm_stop", { vm: "TestVM", method: "acpipowerbutton", timeoutMs: 60000 });
    expect(asked).toBe(2);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("state poweroff");
  });

  it("does not wait when timeoutMs is 0", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_stop", { vm: "TestVM", method: "acpipowerbutton", timeoutMs: 0 });
    expect(mockVboxManage).toHaveBeenCalledTimes(1);
    expect(result.content[0].text).toContain("not waited for");
  });
});

describe("vm_delete", () => {
  it("deletes VM with files by default", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_delete", { vm: "TestVM", deleteFiles: true });
    expect(mockVboxManage).toHaveBeenCalledWith("unregistervm", "TestVM", "--delete");
    expect(result.content[0].text).toContain("with all files");
  });

  it("unregisters VM without deleting files", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_delete", { vm: "TestVM", deleteFiles: false });
    expect(mockVboxManage).toHaveBeenCalledWith("unregistervm", "TestVM");
    expect(result.content[0].text).toContain("unregistered only");
  });

  describe("after an unattended installation", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "mcp-virtualbox-test-"));
      writeFileSync(join(dir, "Unattended-u1-autounattend.xml"), "<Value>hunter2</Value>");
      writeFileSync(join(dir, "Unattended-u1-aux-floppy.img"), "");
      mockVboxManage.mockResolvedValue("");
      mockParseMachineReadable.mockReturnValue({ UUID: "u1", CfgFile: join(dir, "TestVM.vbox") });
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
      mockParseMachineReadable.mockReset();
    });

    it("removes the answer files VirtualBox leaves behind, and the folder with them", async () => {
      await callTool("vm_delete", { vm: "TestVM", deleteFiles: true });
      expect(mockVboxManage.mock.calls).toEqual([["showvminfo", "TestVM", "--machinereadable"], ["unregistervm", "TestVM", "--delete"]]);
      expect(existsSync(dir)).toBe(false);
    });

    it("leaves anything else in the folder alone", async () => {
      writeFileSync(join(dir, "Unattended-u2-autounattend.xml"), "another VM's");
      writeFileSync(join(dir, "notes.txt"), "mine");
      await callTool("vm_delete", { vm: "TestVM", deleteFiles: true });
      expect(existsSync(join(dir, "Unattended-u1-autounattend.xml"))).toBe(false);
      expect(existsSync(join(dir, "Unattended-u2-autounattend.xml"))).toBe(true);
      expect(existsSync(join(dir, "notes.txt"))).toBe(true);
    });

    it("touches no file when only unregistering", async () => {
      await callTool("vm_delete", { vm: "TestVM", deleteFiles: false });
      expect(mockVboxManage.mock.calls).toEqual([["unregistervm", "TestVM"]]);
      expect(existsSync(join(dir, "Unattended-u1-autounattend.xml"))).toBe(true);
    });
  });

  it("deletes a VM that cannot be asked about itself", async () => {
    mockVboxManage.mockImplementation(async (...args: string[]) => {
      if (args[0] === "showvminfo") throw new Error("VBOX_E_FILE_ERROR");
      return "";
    });
    const result = await callTool("vm_delete", { vm: "TestVM", deleteFiles: true });
    expect(result.content[0].text).toContain("deleted");
    expect(mockVboxManage).toHaveBeenLastCalledWith("unregistervm", "TestVM", "--delete");
  });
});

describe("vm_pause / vm_resume / vm_reset", () => {
  it("pauses VM", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_pause", { vm: "TestVM" });
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "pause");
    expect(result.content[0].text).toContain("paused");
  });

  it("resumes VM", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_resume", { vm: "TestVM" });
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "resume");
    expect(result.content[0].text).toContain("resumed");
  });

  it("resets VM", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_reset", { vm: "TestVM" });
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "reset");
    expect(result.content[0].text).toContain("reset");
  });
});

describe("vm_snapshot", () => {
  it("takes a snapshot", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_snapshot", { vm: "TestVM", action: "take", snapshotName: "snap1" });
    expect(mockVboxManage).toHaveBeenCalledWith("snapshot", "TestVM", "take", "snap1");
    expect(result.content[0].text).toContain("take completed");
  });

  it("restores a snapshot", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_snapshot", { vm: "TestVM", action: "restore", snapshotName: "snap1" });
    expect(mockVboxManage).toHaveBeenCalledWith("snapshot", "TestVM", "restore", "snap1");
  });

  it("deletes a snapshot", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_snapshot", { vm: "TestVM", action: "delete", snapshotName: "snap1" });
    expect(mockVboxManage).toHaveBeenCalledWith("snapshot", "TestVM", "delete", "snap1");
  });

  it("lists snapshots", async () => {
    mockVboxManage.mockResolvedValue('SnapshotName="snap1"\nSnapshotUUID="uuid1"\n');
    const result = await callTool("vm_snapshot", { vm: "TestVM", action: "list" });
    expect(result.content[0].text).toContain("snap1");
  });

  it("handles no snapshots gracefully", async () => {
    mockVboxManage.mockRejectedValue(new Error("does not have any snapshots"));
    const result = await callTool("vm_snapshot", { vm: "TestVM", action: "list" });
    expect(result.content[0].text).toBe("No snapshots.");
  });

  it("requires snapshotName for take/restore/delete", async () => {
    const result = await callTool("vm_snapshot", { vm: "TestVM", action: "take" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("snapshotName is required");
  });
});

describe("vm_modify", () => {
  it("passes args to modifyvm", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_modify", { vm: "TestVM", args: ["--memory", "4096"] });
    expect(mockVboxManage).toHaveBeenCalledWith("modifyvm", "TestVM", "--memory", "4096");
    expect(result.content[0].text).toContain("--memory 4096");
  });
});

describe("vm_shared_folder_add", () => {
  it("adds persistent shared folder", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_shared_folder_add", {
      vm: "TestVM", name: "share1", hostPath: "D:\\Share", writable: true, automount: true, transient: false,
    });
    const call = mockVboxManage.mock.calls[0];
    expect(call).toContain("sharedfolder");
    expect(call).not.toContain("--transient");
    expect(call).toContain("--automount");
    expect(result.content[0].text).toContain("read-write");
  });

  it("adds transient readonly shared folder", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_shared_folder_add", {
      vm: "TestVM", name: "share1", hostPath: "D:\\Share", transient: true, writable: false, automount: true,
    });
    const call = mockVboxManage.mock.calls[0];
    expect(call).toContain("--transient");
    expect(call).toContain("--readonly");
  });
});

describe("vm_shared_folder_remove", () => {
  it("removes shared folder", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_shared_folder_remove", { vm: "TestVM", name: "share1", transient: false });
    expect(mockVboxManage).toHaveBeenCalledWith("sharedfolder", "remove", "TestVM", "--name", "share1");
  });

  it("removes transient shared folder", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_shared_folder_remove", { vm: "TestVM", name: "share1", transient: true });
    const call = mockVboxManage.mock.calls[0];
    expect(call).toContain("--transient");
  });
});

describe("vm_attach_media", () => {
  it("attaches ISO", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_attach_media", {
      vm: "TestVM", storagectl: "IDE", port: 0, device: 0, type: "dvddrive", medium: "C:\\ISOs\\win.iso",
    });
    expect(mockVboxManage).toHaveBeenCalledWith(
      "storageattach", "TestVM", "--storagectl", "IDE", "--port", "0", "--device", "0", "--type", "dvddrive", "--medium", "C:\\ISOs\\win.iso",
    );
    expect(result.content[0].text).toContain("Attached");
  });

  it("ejects media", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_attach_media", { vm: "TestVM", storagectl: "IDE", port: 0, device: 0, type: "dvddrive", medium: "emptydrive" });
    const call = mockVboxManage.mock.calls[0];
    expect(call).toContain("emptydrive");
  });
});

describe("vm_list_ostypes", () => {
  it("parses new VBox 7.1+ format", async () => {
    mockVboxManage.mockResolvedValue(
      "Supported guest OS types:\n\nID / Description: WindowsXP -- Windows XP (32-bit)\nFamily:           Windows\n\nID / Description: Ubuntu_64 -- Ubuntu (64-bit)\nFamily:           Linux\n",
    );
    const result = await callTool("vm_list_ostypes");
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual([
      { id: "WindowsXP", description: "Windows XP (32-bit)" },
      { id: "Ubuntu_64", description: "Ubuntu (64-bit)" },
    ]);
  });

  it("parses old VBox format", async () => {
    mockVboxManage.mockResolvedValue("ID:          WindowsXP\nDescription: Windows XP\n\nID:          Ubuntu_64\nDescription: Ubuntu (64-bit)\n");
    const result = await callTool("vm_list_ostypes");
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual([
      { id: "WindowsXP", description: "Windows XP" },
      { id: "Ubuntu_64", description: "Ubuntu (64-bit)" },
    ]);
  });
});

// VBoxManage reads "additions" as the Guest Additions ISO only where a DVD
// drive already exists; on an empty slot it is taken for a file name.
describe("vm_attach_media with the Guest Additions ISO", () => {
  it("puts an empty drive in the slot first", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_attach_media", { vm: "TestVM", storagectl: "IDE", port: 1, device: 0, type: "dvddrive", medium: "additions" });
    const slot = ["storageattach", "TestVM", "--storagectl", "IDE", "--port", "1", "--device", "0", "--type", "dvddrive"];
    expect(mockVboxManage.mock.calls).toEqual([
      [...slot, "--medium", "emptydrive"],
      [...slot, "--medium", "additions"],
    ]);
  });

  it("attaches anything else in one call", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_attach_media", { vm: "TestVM", storagectl: "IDE", port: 0, device: 0, type: "dvddrive", medium: "/isos/a.iso" });
    expect(mockVboxManage).toHaveBeenCalledTimes(1);
  });
});
