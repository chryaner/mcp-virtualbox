import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { readdir, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { vboxManage, vboxManageResult, parseVMList, parseMachineReadable, formatError, VBoxError, type VBoxResult } from "../vbox.js";
import { withPasswordFile } from "./guest-control.js";

// OS types that lack SATA/AHCI drivers and need IDE for disk
const LEGACY_OS_TYPES = new Set([
  "WindowsXP", "WindowsXP_64",
  "Windows2000", "Windows2003", "Windows2003_64",
  "WindowsMe", "Windows98", "Windows95",
  "WindowsNT4", "WindowsNT3x",
  "Windows31",
  "DOS",
]);

function isLegacyOS(osTypeId: string): boolean {
  return LEGACY_OS_TYPES.has(osTypeId) || /^(WindowsXP|Windows200[03]|Windows9|WindowsMe|WindowsNT|Windows31|DOS)/i.test(osTypeId);
}

function getOSDefaults(osTypeId: string): { memoryMB: number; cpus: number; diskSizeMB: number } {
  if (/^(DOS|Windows31|Windows95)/i.test(osTypeId)) return { memoryMB: 64, cpus: 1, diskSizeMB: 2000 };
  if (/^(Windows98|WindowsMe)/i.test(osTypeId)) return { memoryMB: 256, cpus: 1, diskSizeMB: 4000 };
  if (/^(WindowsNT|Windows2000)/i.test(osTypeId)) return { memoryMB: 512, cpus: 1, diskSizeMB: 8000 };
  if (/^WindowsXP/i.test(osTypeId)) return { memoryMB: 512, cpus: 1, diskSizeMB: 10000 };
  if (/^Windows2003/i.test(osTypeId)) return { memoryMB: 1024, cpus: 1, diskSizeMB: 20000 };
  if (/^(WindowsVista|Windows2008|Windows7)/i.test(osTypeId)) return { memoryMB: 2048, cpus: 2, diskSizeMB: 40000 };
  if (/^(Windows8|Windows2012|Windows10|Windows11|Windows2016|Windows2019|Windows2022)/i.test(osTypeId)) return { memoryMB: 4096, cpus: 2, diskSizeMB: 50000 };
  if (/^(Ubuntu|Debian|Fedora|RedHat|Linux)/i.test(osTypeId)) return { memoryMB: 2048, cpus: 2, diskSizeMB: 25000 };
  return { memoryMB: 2048, cpus: 2, diskSizeMB: 40000 };
}

// States in which a VM is not running and can be changed.
const STOPPED_STATES = new Set(["poweroff", "saved", "aborted", "aborted-saved"]);
const STOP_POLL_MS = 500;

async function vmState(vm: string): Promise<string> {
  try {
    const info = parseMachineReadable(await vboxManage("showvminfo", vm, "--machinereadable"));
    return info["VMState"] || "unknown";
  } catch {
    return "inaccessible";
  }
}

// A failed `VBoxManage unattended`, worded as vboxManage() words any failure.
// Its stdout is never quoted: `unattended install` lists the values it uses
// there, the password among them.
function unattendedFailure(result: VBoxResult): string {
  const said = result.stderr.trim() || `exit code ${result.exitCode}, no explanation`;
  return formatError(new VBoxError("unattended", result.stderr, `VBoxManage unattended failed: ${said}`));
}

// `unregistervm --delete` does not count the files of an unattended
// installation among a VM's own. It leaves them, the answer file with the
// account's password among them, and with them the VM's folder.
async function removeUnattendedFiles(cfgFile: string, uuid: string): Promise<void> {
  const dir = dirname(cfgFile);
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(names.filter(n => n.startsWith(`Unattended-${uuid}-`)).map(n => rm(join(dir, n), { force: true })));
  // Succeeds only on a folder that is now empty, as VirtualBox leaves none behind either.
  await rmdir(dir).catch(() => {});
}

// map() with at most `limit` calls in flight, results in input order.
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function registerLifecycleTools(server: McpServer) {
  server.tool("vm_list", "List all VirtualBox VMs with their state: running, paused, saved, poweroff, aborted, or another VirtualBox state name. A VM whose settings cannot be read is listed as inaccessible.", {}, { title: "List VMs", readOnlyHint: true, openWorldHint: false }, async () => {
    const vms = parseVMList(await vboxManage("list", "vms"));
    // `list runningvms` cannot tell a paused VM from a running one, and says
    // nothing of a saved or aborted one. Each VM is asked for its own state,
    // a few at a time: one VBoxManage process per VM.
    const result = await mapLimited(vms, 8, async (vm) => ({ ...vm, state: await vmState(vm.uuid) }));
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  server.tool("vm_info", "Get detailed VM info", { vm: z.string().describe("VM name or UUID") }, { title: "Show VM settings", readOnlyHint: true, openWorldHint: false }, async ({ vm }) => {
    const output = await vboxManage("showvminfo", vm, "--machinereadable");
    const info = parseMachineReadable(output);
    return { content: [{ type: "text", text: JSON.stringify(info, null, 2) }] };
  });

  server.tool(
    "vm_create",
    "Create a new VM with OS type, RAM, disk, CPU, controllers, and USB tablet mouse. Auto-detects legacy OS types (WindowsXP, Windows2000, DOS, etc.) and uses IDE instead of SATA since they lack AHCI drivers. Defaults for RAM/CPU/disk are chosen based on OS type if not specified.",
    {
      name: z.string().describe("VM name"),
      osTypeId: z.string().describe("OS type ID (use vm_list_ostypes to find)"),
      memoryMB: z.number().optional().describe("RAM in MB (auto-detected from OS type if not set)"),
      cpus: z.number().optional().describe("Number of CPUs (auto-detected from OS type if not set)"),
      diskSizeMB: z.number().optional().describe("Disk size in MB (auto-detected from OS type if not set)"),
      basedir: z.string().optional().describe("Base directory for VM files"),
    },
    { title: "Create a VM", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ name, osTypeId, memoryMB, cpus, diskSizeMB, basedir }) => {
      const defaults = getOSDefaults(osTypeId);
      const finalMemory = memoryMB ?? defaults.memoryMB;
      const finalCpus = cpus ?? defaults.cpus;
      const finalDisk = diskSizeMB ?? defaults.diskSizeMB;
      const legacy = isLegacyOS(osTypeId);

      // Create VM
      const createArgs = ["createvm", "--name", name, "--ostype", osTypeId, "--register"];
      if (basedir) createArgs.push("--basefolder", basedir);
      await vboxManage(...createArgs);

      // Get VM folder path
      const info = parseMachineReadable(await vboxManage("showvminfo", name, "--machinereadable"));
      const cfgFile = info["CfgFile"] || "";
      const vmDir = cfgFile.replace(/[/\\][^/\\]+$/, "");

      // Configure VM settings
      await vboxManage(
        "modifyvm", name,
        "--memory", String(finalMemory),
        "--cpus", String(finalCpus),
        "--mouse", "usbtablet",
        "--graphicscontroller", "vboxsvga",
        "--vram", "128",
        "--audio-enabled", "off",
        "--nic1", "nat",
      );

      // Create and attach disk
      const diskPath = join(vmDir, `${name}.vdi`);
      await vboxManage("createmedium", "disk", "--filename", diskPath, "--size", String(finalDisk), "--format", "VDI");

      if (legacy) {
        // Legacy OS: IDE only - HDD on primary master, DVD on secondary master
        await vboxManage("storagectl", name, "--name", "IDE", "--add", "ide");
        await vboxManage("storageattach", name, "--storagectl", "IDE", "--port", "0", "--device", "0", "--type", "hdd", "--medium", diskPath);
        // Leave IDE port 1 device 0 free for CD/DVD
      } else {
        // Modern OS: SATA for disk, IDE for DVD
        await vboxManage("storagectl", name, "--name", "SATA", "--add", "sata", "--controller", "IntelAhci", "--portcount", "2");
        await vboxManage("storagectl", name, "--name", "IDE", "--add", "ide");
        await vboxManage("storageattach", name, "--storagectl", "SATA", "--port", "0", "--device", "0", "--type", "hdd", "--medium", diskPath);
      }

      const storageNote = legacy
        ? "Storage: IDE only (legacy OS - no AHCI/SATA drivers). HDD on IDE port 0, attach ISO to IDE port 1."
        : "Storage: SATA for HDD, IDE for DVD. Attach ISO to IDE port 0.";

      return { content: [{ type: "text", text: `VM "${name}" created successfully.\nOS: ${osTypeId}, RAM: ${finalMemory}MB, CPUs: ${finalCpus}, Disk: ${finalDisk}MB\nUSB tablet mouse enabled for absolute positioning.\n${storageNote}` }] };
    },
  );

  server.tool(
    "vm_clone",
    "Clone a VM into a new one with its own name and UUID. A full clone (the default) copies every disk and can take minutes; a running VM can only be cloned from a snapshot. A linked clone takes seconds: its disks hold only what changes from a snapshot of the source, so it needs snapshotName, and it has to be deleted before that snapshot or the source VM. The clone has the source's settings, NAT port forwards included: when two running VMs forward the same host port, only the one started first gets it. Returns the new VM's name and UUID.",
    {
      vm: z.string().describe("Name or UUID of the VM to clone"),
      name: z.string().describe("Name for the new VM"),
      snapshotName: z.string().optional().describe("Clone the VM as it was at this snapshot, not as it is now. A clone of a snapshot taken while the VM was running starts by resuming from that moment"),
      linked: z.boolean().default(false).describe("Make a linked clone instead of a full copy. Needs snapshotName"),
      keepMacs: z.boolean().default(false).describe("Keep the source's MAC addresses instead of generating new ones. A guest whose network settings name the card's address, as an Ubuntu cloud image's do, boots without network on a new one. Two VMs on one network (bridged, internal) must not share an address; with NAT each VM has a network of its own"),
    },
    { title: "Clone a VM", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ vm, name, snapshotName, linked, keepMacs }) => {
      if (linked && !snapshotName) {
        return { content: [{ type: "text", text: "A linked clone is made from a snapshot: pass snapshotName. Take one first with vm_snapshot if the VM has none." }], isError: true };
      }
      // VirtualBox's own error for this is about media it failed to lock.
      const state = snapshotName ? "" : await vmState(vm);
      if (state === "running" || state === "paused") {
        return { content: [{ type: "text", text: `VM "${vm}" is ${state}: only a snapshot of it can be cloned. Take one with vm_snapshot and pass snapshotName, or stop the VM first.` }], isError: true };
      }
      // Chosen here rather than read back by name: a name need not be unique.
      const uuid = randomUUID();
      const args = ["clonevm", vm, "--name", name, "--uuid", uuid, "--register"];
      if (snapshotName) args.push("--snapshot", snapshotName);
      const options = [linked && "link", keepMacs && "keepallmacs"].filter(Boolean);
      if (options.length) args.push("--options", options.join(","));
      await vboxManage(...args);
      return { content: [{ type: "text", text: JSON.stringify({ name, uuid }, null, 2) }] };
    },
  );

  server.tool(
    "vm_import",
    "Import a virtual appliance (.ova or .ovf file) as a new VM, with new MAC addresses for its network cards. A large disk takes minutes. An appliance can hold more than one VM: all of them are imported, and name, cpus and memoryMB go to the first. Returns the name and UUID of every VM created.",
    {
      path: z.string().describe("Path on the host to the .ova or .ovf file"),
      name: z.string().optional().describe("Name for the VM (default: the appliance's own, with a number added if a VM already has it)"),
      cpus: z.number().optional().describe("Number of CPUs (default: the appliance's own)"),
      memoryMB: z.number().optional().describe("RAM in MB (default: the appliance's own)"),
    },
    { title: "Import an appliance", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ path, name, cpus, memoryMB }) => {
      const before = parseVMList(await vboxManage("list", "vms"));
      // VirtualBox can report a taken name as a disk file it could not create.
      if (name && before.some(v => v.name === name)) {
        return { content: [{ type: "text", text: `A VM named "${name}" already exists: import under another name.` }], isError: true };
      }
      const first: string[] = [];
      if (name) first.push("--vmname", name);
      if (cpus !== undefined) first.push("--cpus", String(cpus));
      if (memoryMB !== undefined) first.push("--memory", String(memoryMB));
      // VBoxManage takes these only after --vsys, the number of the VM they are for.
      await vboxManage("import", path, ...(first.length ? ["--vsys", "0", ...first] : []));
      // The name is VirtualBox's choice when none was given, and there can be
      // several VMs: what was imported is what is registered now and was not before.
      const known = new Set(before.map(v => v.uuid));
      const created = parseVMList(await vboxManage("list", "vms")).filter(v => !known.has(v.uuid));
      return { content: [{ type: "text", text: JSON.stringify(created, null, 2) }] };
    },
  );

  server.tool(
    "vm_iso_info",
    "Identify an installer ISO: the operating system VirtualBox finds on it (osTypeId, as vm_create takes it), its version, the editions a Windows ISO holds, and whether vm_unattended_install can install it.",
    { iso: z.string().describe("Path on the host to the ISO file") },
    { title: "Identify an installer ISO", readOnlyHint: true, openWorldHint: false },
    async ({ iso }) => {
      // The exit code is no verdict here: a Windows XP ISO is identified, and
      // the command still ends with an error (E_NOTIMPL, on 7.2).
      const result = await vboxManageResult("unattended", "detect", `--iso=${iso}`, "--machine-readable");
      const found = parseMachineReadable(result.stdout);
      if (!found["OSTypeId"]) {
        return { content: [{ type: "text", text: `VirtualBox does not recognise an operating system on "${iso}".\n${unattendedFailure(result)}` }], isError: true };
      }
      // ImageIndex6="Windows 10 Pro (...)": the number is what imageIndex takes.
      const images = Object.entries(found)
        .filter(([key]) => /^ImageIndex\d+$/.test(key))
        .map(([key, name]) => ({ index: Number(key.slice("ImageIndex".length)), name }));
      const info = {
        osTypeId: found["OSTypeId"],
        version: found["OSVersion"],
        flavor: found["OSFlavor"],
        languages: found["OSLanguages"],
        images,
        unattendedInstall: found["IsInstallSupported"] === "on",
      };
      return { content: [{ type: "text", text: JSON.stringify(info, null, 2) }] };
    },
  );

  server.tool(
    "vm_unattended_install",
    "Install an operating system from an ISO without the vision loop: VirtualBox answers the installer's questions itself and creates the user account. For an ISO that vm_iso_info reports as unattendedInstall. The VM has to be powered off with an empty disk, as vm_create makes it: it boots from its disk first and reaches the installer only while nothing is installed there. The call attaches the ISO, starts the VM and returns: the installation then runs by itself for 10 to 40 minutes, and the answer says how to tell that it has finished. VirtualBox keeps the installer's answer file, with the password in clear text, in the VM's folder until vm_delete removes the VM.",
    {
      vm: z.string().describe("VM name or UUID"),
      iso: z.string().describe("Path on the host to the installer ISO"),
      username: z.string().describe("Account to create in the guest. On Windows it is an administrator, on Debian it may use sudo"),
      password: z.string().describe("Password of that account"),
      hostname: z.string().optional().describe("Host name of the guest, with a domain: 'build1.example.com' (default: the VM's name with .myguest.virtualbox.org)"),
      installAdditions: z.boolean().default(true).describe("Install Guest Additions at the end, from this host's own ISO, so that vm_guest_exec works afterwards"),
      imageIndex: z.number().optional().describe("Edition of a Windows ISO to install: an index from vm_iso_info (default 1)"),
      productKey: z.string().optional().describe("Windows product key, for an ISO that does not install without one"),
      headless: z.boolean().default(true).describe("Start headless (true) or with GUI (false)"),
      args: z.array(z.string()).default([]).describe("Further options of VBoxManage unattended install, e.g. ['--time-zone=Europe/Berlin']"),
    },
    { title: "Install an OS unattended", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, iso, username, password, hostname, installAdditions, imageIndex, productKey, headless, args }) => {
      const options = [
        `--iso=${iso}`,
        `--user=${username}`,
        installAdditions ? "--install-additions" : "--no-install-additions",
        `--start-vm=${headless ? "headless" : "gui"}`,
      ];
      if (hostname) options.push(`--hostname=${hostname}`);
      if (imageIndex !== undefined) options.push(`--image-index=${imageIndex}`);
      if (productKey) options.push(`--key=${productKey}`);
      // --password-file is the option's older name, which 7.2 still takes. Older manuals do not have
      // --user-password-file, its new one.
      const result = await withPasswordFile(password, (file) =>
        vboxManageResult("unattended", "install", vm, ...options, `--password-file=${file}`, ...args));
      if (result.exitCode !== 0) {
        return { content: [{ type: "text", text: `Unattended install not started: ${unattendedFailure(result)}` }], isError: true };
      }
      // What VirtualBox detected and chose, from the list of values it prints.
      const value = (name: string) => result.stdout.match(new RegExp(`^\\s*${name} = (.+)$`, "m"))?.[1].trim() ?? "";
      const osType = value("detectedOSTypeId");
      const os = [osType, value("detectedOSVersion")].filter(Boolean).join(" ");
      const image = result.stdout.match(/^\s*detectedImage\[\d+\]\* = #(\d+): (.+)$/m);
      // Measured with Windows 10 on VirtualBox 7.2: the additions report
      // themselves running at the end of the installation, and the guest
      // answers every command with "not ready (yet)" until it has restarted.
      const restart = osType.startsWith("Windows")
        ? " Then restart the guest once (vm_stop with method acpipowerbutton, vm_start): Windows takes no command through newly installed Guest Additions before that."
        : "";
      const lines = [
        `Unattended installation${os ? ` of ${os}` : ""} started on "${vm}".${image ? ` Image ${image[1]}: ${image[2].trim()}.` : ""}`,
        "It runs by itself from here and restarts the guest on its way: allow 10 to 40 minutes.",
        installAdditions
          ? `It is finished when Guest Additions run: call vm_wait_for_guest_additions, and again while it times out.${restart} After that vm_guest_exec works as "${username}".`
          : "Without Guest Additions only the screen tells when it is finished: vm_screenshot.",
        "If it stops at a question or an error, vm_screenshot shows it, and the keyboard and mouse tools can answer.",
      ];
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  server.tool(
    "vm_start",
    "Start a VM",
    {
      vm: z.string().describe("VM name or UUID"),
      headless: z.boolean().default(true).describe("Start headless (true) or with GUI (false)"),
    },
    { title: "Start a VM", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ vm, headless }) => {
      const type = headless ? "headless" : "gui";
      await vboxManage("startvm", vm, "--type", type);
      return { content: [{ type: "text", text: `VM "${vm}" started (${type}).` }] };
    },
  );

  server.tool(
    "vm_stop",
    "Stop a VM and wait until it is off, so that the next call can restore a snapshot, change a setting or delete it.",
    {
      vm: z.string().describe("VM name or UUID"),
      method: z.enum(["poweroff", "acpipowerbutton", "savestate"]).default("poweroff").describe("Stop method: poweroff pulls the plug, acpipowerbutton asks the guest OS to shut down (a guest may ignore it), savestate saves the running state to disk"),
      timeoutMs: z.number().default(45000).describe("How long to wait for the VM to be off, in ms. 0 returns at once without waiting."),
    },
    { title: "Stop a VM", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, method, timeoutMs }) => {
      await vboxManage("controlvm", vm, method);
      if (timeoutMs <= 0) {
        return { content: [{ type: "text", text: `VM "${vm}": ${method} sent, not waited for.` }] };
      }
      const start = Date.now();
      let state = "";
      for (;;) {
        try {
          const info = parseMachineReadable(await vboxManage("showvminfo", vm, "--machinereadable"));
          state = info["VMState"] || "";
          // Off, and the process that ran it has let go of it: until then
          // VirtualBox refuses a snapshot restore or a delete as "locked".
          if (STOPPED_STATES.has(state) && !info["SessionName"]) {
            return { content: [{ type: "text", text: `VM "${vm}" stopped (${method}), state ${state}.` }] };
          }
        } catch {
          // A VM in the middle of shutting down can fail to answer at all
          // ("Failed to get a console object from the direct session"). That
          // is one more "not yet", not a failure to stop.
          state = "shutting down";
        }
        if (Date.now() - start >= timeoutMs) break;
        await new Promise(r => setTimeout(r, STOP_POLL_MS));
      }
      const hint = method === "acpipowerbutton"
        ? " The guest may be ignoring the power button (no ACPI support, a login screen that swallows it, or a shutdown still in progress). Check its state with vm_list, or stop it with method poweroff."
        : "";
      return {
        content: [{ type: "text", text: `VM "${vm}" is still ${state || "in an unknown state"} ${timeoutMs} ms after ${method}.${hint}` }],
        isError: true,
      };
    },
  );

  server.tool(
    "vm_delete",
    "Delete a VM and optionally all its files (disks, snapshots, etc.)",
    {
      vm: z.string().describe("VM name or UUID"),
      deleteFiles: z.boolean().default(true).describe("Also delete all associated files (disk images, etc.)"),
    },
    { title: "Delete a VM", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, deleteFiles }) => {
      // Asked while the VM is still there to ask. A VM that cannot answer is deleted all the same.
      const info = deleteFiles
        ? await vboxManage("showvminfo", vm, "--machinereadable").then(parseMachineReadable, () => undefined)
        : undefined;
      const args = ["unregistervm", vm];
      if (deleteFiles) args.push("--delete");
      await vboxManage(...args);
      if (info?.["CfgFile"] && info["UUID"]) await removeUnattendedFiles(info["CfgFile"], info["UUID"]);
      return { content: [{ type: "text", text: `VM "${vm}" deleted${deleteFiles ? " (with all files)" : " (unregistered only)"}.` }] };
    },
  );

  server.tool(
    "vm_pause",
    "Pause a running VM",
    { vm: z.string().describe("VM name or UUID") },
    { title: "Pause a VM", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ vm }) => {
      await vboxManage("controlvm", vm, "pause");
      return { content: [{ type: "text", text: `VM "${vm}" paused.` }] };
    },
  );

  server.tool(
    "vm_resume",
    "Resume a paused VM",
    { vm: z.string().describe("VM name or UUID") },
    { title: "Resume a VM", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ vm }) => {
      await vboxManage("controlvm", vm, "resume");
      return { content: [{ type: "text", text: `VM "${vm}" resumed.` }] };
    },
  );

  server.tool(
    "vm_reset",
    "Hard reset a running VM (like pressing the reset button)",
    { vm: z.string().describe("VM name or UUID") },
    { title: "Reset a VM", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm }) => {
      await vboxManage("controlvm", vm, "reset");
      return { content: [{ type: "text", text: `VM "${vm}" reset.` }] };
    },
  );

  server.tool(
    "vm_shared_folder_add",
    "Add a shared folder between host and guest. Requires Guest Additions in the guest. The folder appears as a network drive in Windows guests or can be mounted in Linux guests.",
    {
      vm: z.string().describe("VM name or UUID"),
      name: z.string().describe("Share name (used to identify the folder in the guest)"),
      hostPath: z.string().describe("Absolute path on the host to share"),
      writable: z.boolean().default(true).describe("Allow the guest to write to the folder"),
      automount: z.boolean().default(true).describe("Auto-mount in the guest"),
      transient: z.boolean().default(false).describe("Temporary share that does not persist across VM restarts (can be added while VM is running)"),
    },
    { title: "Add a shared folder", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ vm, name, hostPath, writable, automount, transient }) => {
      const args = transient
        ? ["sharedfolder", "add", vm, "--name", name, "--hostpath", hostPath, "--transient"]
        : ["sharedfolder", "add", vm, "--name", name, "--hostpath", hostPath];
      if (!writable) args.push("--readonly");
      if (automount) args.push("--automount");
      await vboxManage(...args);
      return { content: [{ type: "text", text: `Shared folder "${name}" added: host "${hostPath}" → guest (${writable ? "read-write" : "read-only"}${transient ? ", transient" : ""}).` }] };
    },
  );

  server.tool(
    "vm_shared_folder_remove",
    "Remove a shared folder from a VM",
    {
      vm: z.string().describe("VM name or UUID"),
      name: z.string().describe("Share name to remove"),
      transient: z.boolean().default(false).describe("Remove a transient share (must match how it was added)"),
    },
    { title: "Remove a shared folder", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, name, transient }) => {
      const args = ["sharedfolder", "remove", vm, "--name", name];
      if (transient) args.push("--transient");
      await vboxManage(...args);
      return { content: [{ type: "text", text: `Shared folder "${name}" removed from "${vm}".` }] };
    },
  );

  server.tool(
    "vm_attach_media",
    "Attach ISO/disk to VM, eject media, or attach Guest Additions ISO. For legacy OS VMs (XP, 2000, etc.) ISO goes on IDE port 1 device 0. For modern OS VMs, ISO goes on IDE port 0 device 0.",
    {
      vm: z.string().describe("VM name or UUID"),
      storagectl: z.string().default("IDE").describe("Storage controller name"),
      port: z.number().default(0).describe("Port number"),
      device: z.number().default(0).describe("Device number"),
      type: z.enum(["dvddrive", "hdd"]).default("dvddrive").describe("Medium type"),
      medium: z.string().describe("Path to ISO/disk, 'emptydrive' to eject, or 'additions' for Guest Additions ISO"),
    },
    { title: "Attach or eject a disc or disk", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, storagectl, port, device, type, medium }) => {
      const slot = ["storageattach", vm, "--storagectl", storagectl, "--port", String(port), "--device", String(device), "--type", type];
      if (medium === "additions") {
        // VBoxManage only takes "additions" as the Guest Additions ISO when
        // the slot already holds a DVD drive. On an empty slot it reads the
        // word as a file name and fails with "Could not find file". So the
        // drive goes in first, empty.
        await vboxManage(...slot, "--medium", "emptydrive");
      }
      await vboxManage(...slot, "--medium", medium);
      return { content: [{ type: "text", text: `Attached "${medium}" to ${vm} (${storagectl} port ${port}).` }] };
    },
  );

  server.tool(
    "vm_snapshot",
    "Manage VM snapshots",
    {
      vm: z.string().describe("VM name or UUID"),
      action: z.enum(["take", "restore", "delete", "list"]).describe("Snapshot action"),
      snapshotName: z.string().optional().describe("Snapshot name (required for take/restore/delete)"),
    },
    { title: "Manage snapshots", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, action, snapshotName }) => {
      if (action === "list") {
        try {
          const output = await vboxManage("snapshot", vm, "list", "--machinereadable");
          return { content: [{ type: "text", text: output }] };
        } catch (e) {
          const msg = formatError(e);
          if (msg.includes("does not have any snapshots")) {
            return { content: [{ type: "text", text: "No snapshots." }] };
          }
          return { content: [{ type: "text", text: `Snapshot list failed: ${msg}` }], isError: true };
        }
      }
      if (!snapshotName) {
        return { content: [{ type: "text", text: "snapshotName is required for take/restore/delete." }], isError: true };
      }
      if (action === "take") {
        await vboxManage("snapshot", vm, "take", snapshotName);
      } else if (action === "restore") {
        await vboxManage("snapshot", vm, "restore", snapshotName);
      } else if (action === "delete") {
        await vboxManage("snapshot", vm, "delete", snapshotName);
      }
      return { content: [{ type: "text", text: `Snapshot "${snapshotName}" ${action} completed on "${vm}".` }] };
    },
  );

  server.tool(
    "vm_modify",
    "Modify arbitrary VM settings via VBoxManage modifyvm",
    {
      vm: z.string().describe("VM name or UUID"),
      args: z.array(z.string()).describe("Arguments to pass to modifyvm (e.g. ['--memory', '4096'])"),
    },
    { title: "Change VM settings", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, args }) => {
      await vboxManage("modifyvm", vm, ...args);
      return { content: [{ type: "text", text: `Modified "${vm}" with args: ${args.join(" ")}` }] };
    },
  );

  server.tool("vm_list_ostypes", "List available OS type IDs for VM creation", {}, { title: "List OS types", readOnlyHint: true, openWorldHint: false }, async () => {
    const output = await vboxManage("list", "ostypes");
    // Parse into compact list - handles both old ("ID:" + "Description:") and new ("ID / Description: id -- desc") formats
    const types: Array<{ id: string; description: string }> = [];
    let currentId = "";
    for (const line of output.split("\n")) {
      // New format (VirtualBox 7.1+): "ID / Description: WindowsXP -- Windows XP"
      const combinedMatch = line.match(/^ID\s*\/\s*Description:\s+(\S+)\s+--\s+(.+)/);
      if (combinedMatch) {
        types.push({ id: combinedMatch[1].trim(), description: combinedMatch[2].trim() });
        continue;
      }
      // Old format: separate "ID:" and "Description:" lines
      const idMatch = line.match(/^ID:\s+(.+)/);
      const descMatch = line.match(/^Description:\s+(.+)/);
      if (idMatch) currentId = idMatch[1].trim();
      if (descMatch && currentId) {
        types.push({ id: currentId, description: descMatch[1].trim() });
        currentId = "";
      }
    }
    return { content: [{ type: "text", text: JSON.stringify(types, null, 2) }] };
  });
}
