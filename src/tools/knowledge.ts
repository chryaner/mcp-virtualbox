import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

interface InstallGuide {
  osType: string;
  displayName: string;
  recommendedSettings: {
    memoryMB: number;
    cpus: number;
    diskSizeMB: number;
    diskController: string;
  };
  installSteps: string[];
  gotchas: string[];
  postInstall: string[];
  guestExecTips?: string[];
}

const WINDOWS_GUEST_EXEC_TIPS = [
  "CRITICAL: Windows accounts with BLANK passwords CANNOT use vm_guest_exec. You MUST set a password first via the vision loop: Win+R → cmd → 'net user <username> <password>'",
  "Use executable='C:\\\\WINDOWS\\\\system32\\\\cmd.exe' with args=['/c', 'command', 'arg1', 'arg2']",
  "Each argument MUST be a SEPARATE array element. WRONG: ['/c', 'dir C:\\\\'] - RIGHT: ['/c', 'dir', 'C:\\\\']",
  "VBoxManage guestcontrol BREAKS arguments containing spaces (e.g. 'Program Files', 'Windows NT'). The spaces cause argument splitting on the guest side.",
  "Workaround for commands with spaces: use vm_guest_copy_to to write a .bat script to the guest, then execute the .bat with vm_guest_exec",
  "Alternative workaround: use 8.3 short names (e.g. 'PROGRA~1' instead of 'Program Files')",
  "For complex multi-step operations, write a batch script and copy it to the guest rather than running many individual commands",
];

const INSTALL_GUIDES: Record<string, InstallGuide> = {
  windowsxp: {
    osType: "WindowsXP",
    displayName: "Windows XP Professional SP3",
    recommendedSettings: {
      memoryMB: 512,
      cpus: 1,
      diskSizeMB: 10000,
      diskController: "IDE",
    },
    installSteps: [
      "1. Create VM with osTypeId='WindowsXP' (vm_create auto-uses IDE for disk)",
      "2. Attach ISO to IDE port 1 device 0: vm_attach_media(storagectl='IDE', port=1, device=0, type='dvddrive')",
      "3. Start VM headless, wait 5-10s for boot",
      "4. Screenshot → 'Welcome to Setup' screen → press ENTER to install",
      "5. Screenshot → EULA → press F8 to agree",
      "6. Screenshot → Partition screen → press ENTER to use unpartitioned space",
      "7. Screenshot → Format screen → select 'NTFS (Quick)' (arrow up to it) → ENTER",
      "8. Wait ~2-5 min for file copy + reboot. Take screenshots every 15-20s to monitor",
      "9. After reboot, GUI setup starts automatically. Screens in order:",
      "   a. Regional settings → press ENTER (Next)",
      "   b. Name/Organization → type name, press ENTER",
      "   c. Product Key → enter 25-char VL key (tab auto-advances between fields)",
      "   d. Computer name + admin password → fill in, ENTER",
      "   e. Date/Time → press ENTER",
      "   f. Network settings → 'Typical' is selected, press ENTER",
      "   g. Workgroup → press ENTER",
      "10. Wait ~5-10 min for 'Installing Windows' phase to complete + reboot",
      "11. After final reboot: Welcome screen → press ENTER, skip registration, set username",
      "12. Desktop appears - XP is installed!",
    ],
    gotchas: [
      "CRITICAL: Windows XP has NO SATA/AHCI drivers. Disk MUST be on IDE controller, not SATA. vm_create handles this automatically.",
      "IDE layout: port 0 device 0 = HDD, port 1 device 0 = DVD/ISO",
      "VL (Volume License) ISOs require a product key - cannot be skipped",
      "XP only supports 1 CPU effectively (use cpus=1)",
      "512MB RAM is the sweet spot - more than 512MB gives diminishing returns, less causes slow setup",
      "After format + file copy, VM auto-reboots into GUI setup - no intervention needed during reboot",
      "The setup reboots multiple times - don't assume a reboot means it's done",
      "Guest Additions: after install, attach additions ISO and run D:\\VBoxWindowsAdditions.exe from inside the VM",
      "CRITICAL: Windows accounts with BLANK passwords cannot use VBoxManage guestcontrol. You MUST set a password (e.g. 'net user <username> <password>') before vm_guest_exec will work.",
    ],
    postInstall: [
      "Install Guest Additions for clipboard, shared folders, and better display",
      "Enable WinRM for text-based control: run in cmd as admin:",
      "  winrm quickconfig -q",
      "  winrm set winrm/config/service/auth @{Basic=\"true\"}",
      "  winrm set winrm/config/service @{AllowUnencrypted=\"true\"}",
      "Add NAT port forward: vm_add_nat_port_forward(name='winrm', hostPort=5985, guestPort=5985)",
      "Then use vm_exec_winrm for efficient text-based control",
    ],
    guestExecTips: WINDOWS_GUEST_EXEC_TIPS,
  },
  windows7: {
    osType: "Windows7_64",
    displayName: "Windows 7",
    recommendedSettings: {
      memoryMB: 2048,
      cpus: 2,
      diskSizeMB: 40000,
      diskController: "SATA",
    },
    installSteps: [
      "1. Create VM with osTypeId='Windows7_64'",
      "2. Attach ISO to IDE port 0: vm_attach_media(storagectl='IDE', port=0, device=0, type='dvddrive')",
      "3. Start VM, wait for 'Press any key to boot from CD/DVD' → send ENTER quickly",
      "4. Language selection → ENTER for defaults",
      "5. 'Install now' button → click or press ENTER",
      "6. License terms → check 'I accept' (click checkbox) → Next",
      "7. Installation type → 'Custom (advanced)'",
      "8. Disk selection → select unallocated space → Next",
      "9. Wait 15-30 min for install + reboots",
      "10. After final reboot: username, password, product key, updates, time zone",
      "11. Desktop appears - Windows 7 installed!",
    ],
    gotchas: [
      "Windows 7 supports SATA/AHCI - use default SATA controller",
      "'Press any key to boot from CD' timeout is short - send a key quickly after start",
      "After first reboot, do NOT press a key to boot from CD again - let it boot from disk",
      "VBoxSVGA graphics controller works well with Windows 7",
      "Windows accounts with BLANK passwords cannot use VBoxManage guestcontrol - set a password first.",
    ],
    postInstall: [
      "Install Guest Additions for better display and integration",
      "Enable WinRM or install OpenSSH for text-based control",
      "Add NAT port forward for remote access",
    ],
    guestExecTips: WINDOWS_GUEST_EXEC_TIPS,
  },
  windows10: {
    osType: "Windows10_64",
    displayName: "Windows 10/11",
    recommendedSettings: {
      memoryMB: 4096,
      cpus: 2,
      diskSizeMB: 50000,
      diskController: "SATA",
    },
    installSteps: [
      "1. Create VM with osTypeId='Windows10_64' or 'Windows11_64'",
      "2. For Windows 11: need TPM and Secure Boot - may require registry hack during install",
      "3. Attach ISO to IDE port 0: vm_attach_media(storagectl='IDE', port=0, device=0, type='dvddrive')",
      "4. Start VM, send key at 'Press any key to boot from CD/DVD'",
      "5. Language → Next → 'Install now'",
      "6. Product key → 'I don't have a product key' to skip",
      "7. Select edition → Next → Accept license → Custom install",
      "8. Disk → select unallocated → Next",
      "9. Wait 15-30 min for install + reboots",
      "10. OOBE: region, keyboard, network (skip internet if possible), user account",
      "11. Desktop appears!",
    ],
    gotchas: [
      "Windows 10/11 supports SATA - use default controller",
      "Windows 11 requires TPM 2.0 - VirtualBox 7+ can emulate it",
      "To bypass Win11 TPM check: at install screen, Shift+F10 → regedit → add DWORD LabConfig\\BypassTPMCheck=1 under HKLM\\SYSTEM\\Setup",
      "OOBE tries to force Microsoft account - disconnect network or use bypass (oobe\\bypassnro)",
      "4GB RAM minimum for smooth experience",
      "Windows accounts with BLANK passwords cannot use VBoxManage guestcontrol - set a password first.",
    ],
    postInstall: [
      "Install Guest Additions",
      "OpenSSH server available in Settings → Apps → Optional Features",
      "WinRM: run 'winrm quickconfig -q' in admin PowerShell",
      "Add NAT port forwards for SSH (22) or WinRM (5985)",
    ],
    guestExecTips: WINDOWS_GUEST_EXEC_TIPS,
  },
  ubuntu: {
    osType: "Ubuntu_64",
    displayName: "Ubuntu Linux",
    recommendedSettings: {
      memoryMB: 2048,
      cpus: 2,
      diskSizeMB: 25000,
      diskController: "SATA",
    },
    installSteps: [
      "1. Create VM with osTypeId='Ubuntu_64'",
      "2. Attach ISO to IDE port 0: vm_attach_media(storagectl='IDE', port=0, device=0, type='dvddrive')",
      "3. Start VM, wait for GRUB menu → 'Install Ubuntu' or 'Try Ubuntu'",
      "4. Follow installer: language, keyboard, installation type, disk, timezone, user",
      "5. Wait 10-20 min for install",
      "6. Reboot, remove ISO when prompted",
      "7. Login → desktop ready",
    ],
    gotchas: [
      "Ubuntu Server: text-mode installer, much faster - good for headless VMs",
      "Ubuntu Desktop installer can be slow in VM - be patient with screenshots",
      "SATA works fine for all modern Linux",
      "SSH server: Ubuntu Server includes it by default; Desktop needs 'sudo apt install openssh-server'",
    ],
    postInstall: [
      "Install Guest Additions: sudo apt install virtualbox-guest-additions-iso (or mount additions ISO)",
      "SSH is the best way to control Linux VMs - add NAT port forward: vm_add_nat_port_forward(name='ssh', hostPort=2222, guestPort=22)",
      "Then use vm_exec_ssh(port=2222, username='user', password='pass', command='...')",
    ],
  },
};

// Aliases
INSTALL_GUIDES["winxp"] = INSTALL_GUIDES["windowsxp"];
INSTALL_GUIDES["xp"] = INSTALL_GUIDES["windowsxp"];
INSTALL_GUIDES["win7"] = INSTALL_GUIDES["windows7"];
INSTALL_GUIDES["win10"] = INSTALL_GUIDES["windows10"];
INSTALL_GUIDES["win11"] = INSTALL_GUIDES["windows10"];
INSTALL_GUIDES["windows11"] = INSTALL_GUIDES["windows10"];
INSTALL_GUIDES["linux"] = INSTALL_GUIDES["ubuntu"];

// What goes wrong with any guest, whatever is being installed. Each of these
// cost a test run to find out.
const TROUBLESHOOTING = [
  "The screen stops changing early in boot (a kernel log that has halted, a logo that never moves): under nested virtualization - a cloud VM, or a Windows host with Hyper-V, WSL2 or Docker Desktop on - a guest sometimes hangs in the first seconds of its boot and never recovers. Use vm_reset; the same VM then boots. If it keeps happening, give the VM one CPU with vm_modify ['--cpus', '1'] while it is powered off.",
  "Guest Additions must be the same version as the host's VirtualBox, or vm_guest_exec cannot start a session. Install them from the host's own ISO: vm_attach_media with medium 'additions', then run the installer from that disc inside the guest. A Linux distribution's packaged additions are often a major version behind.",
  "vm_guest_exec returns a note that VirtualBox could not read the command's output, although the command ran: VirtualBox 7.2 on a Linux host often loses the output of a command that exits at once. Redirect the output to a file in the guest and fetch it with vm_guest_copy_from, or use vm_exec_ssh.",
  "A click has no effect: absolute mouse positions need a USB tablet as the pointing device. vm_create sets that up. For a VM made elsewhere, power it off and run vm_modify ['--mouse', 'usbtablet'].",
  "vm_guest_copy_to and vm_guest_copy_from take a directory that exists, or the full path of the file to write. The directory a file goes into is not created for you.",
];

export function registerKnowledgeTools(server: McpServer) {
  server.tool(
    "vm_install_guide",
    "Get OS-specific installation guide with step-by-step instructions, gotchas, and recommended settings. Call this BEFORE starting an OS installation to avoid common pitfalls. Available guides: windowsxp, windows7, windows10, windows11, ubuntu, linux",
    {
      os: z.string().describe("OS name: 'windowsxp', 'windows7', 'windows10', 'windows11', 'ubuntu', 'linux'"),
    },
    { title: "Read an OS install guide", readOnlyHint: true, openWorldHint: false },
    async ({ os }) => {
      const guide = INSTALL_GUIDES[os.toLowerCase().replace(/\s+/g, "")];
      if (!guide) {
        const available = [...new Set(Object.values(INSTALL_GUIDES).map(g => g.displayName))];
        return {
          content: [{
            type: "text",
            text: `No guide found for "${os}". Available guides: ${available.join(", ")}\n\nGeneral tips:\n- vm_iso_info tells what is on an ISO, and whether vm_unattended_install can install it with no vision loop\n- Use vm_list_ostypes to find the correct OS type ID\n- Legacy OS (XP, 2000, 98, DOS) need IDE controller - vm_create handles this automatically\n- Modern OS (Vista+, Linux) work fine with SATA\n- Always enable USB tablet mouse (vm_create does this) for accurate mouse clicks\n- After install: set up Guest Additions, then SSH/WinRM for text-based control`,
          }],
        };
      }

      const sections = [
        `# ${guide.displayName} Installation Guide`,
        "",
        "## Try first",
        "- vm_iso_info tells whether VirtualBox can install the ISO by itself. If it can, vm_unattended_install does the whole installation with no screenshots, and the steps below are for an ISO it cannot.",
        "",
        "## Recommended Settings",
        `- OS Type ID: ${guide.osType}`,
        `- RAM: ${guide.recommendedSettings.memoryMB}MB`,
        `- CPUs: ${guide.recommendedSettings.cpus}`,
        `- Disk: ${guide.recommendedSettings.diskSizeMB}MB`,
        `- Disk Controller: ${guide.recommendedSettings.diskController}`,
        "",
        "## Installation Steps",
        ...guide.installSteps,
        "",
        "## Gotchas & Common Pitfalls",
        ...guide.gotchas.map(g => `- ${g}`),
        "",
        "## Post-Install Setup",
        ...guide.postInstall.map(p => `- ${p}`),
        "",
        "## If the VM misbehaves",
        ...TROUBLESHOOTING.map(t => `- ${t}`),
      ];

      if (guide.guestExecTips) {
        sections.push(
          "",
          "## vm_guest_exec Usage (IMPORTANT - read before using)",
          ...guide.guestExecTips.map(t => `- ${t}`),
        );
      }

      const text = sections.join("\n");

      return { content: [{ type: "text", text }] };
    },
  );
}
