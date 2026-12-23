#!/usr/bin/env node
// End-to-end for the unattended installation: vm_iso_info and
// vm_unattended_install put an operating system on an empty VM with nobody
// looking at its screen, and the result is checked from inside the guest,
// through the Guest Additions the installation itself put there.
//
// It installs a whole operating system, which takes 10 to 25 minutes:
//
//   E2E_ISO          installer ISO that VirtualBox can install unattended
//   E2E_IMAGE_INDEX  edition of a Windows ISO to install (default 1)
//   E2E_CPUS         CPUs for the VM (default 1)
//   E2E_KEEP         set to keep the VM when the run fails
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, textOf } from "./mcp-client.mjs";

const ISO = process.env.E2E_ISO;
if (!ISO) {
  console.error("set E2E_ISO (see the top of this file)");
  process.exit(2);
}

const id = randomBytes(3).toString("hex");
const VM = `mcp-e2e-unattended-${id}`;
// Short enough to be a Windows computer name, which has 15 characters.
const HOST = `ua-${id}`;
const USER = "e2euser";
const PASSWORD = "E2e-" + randomBytes(6).toString("hex");

const server = await startServer();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let step = "";
let passed = 0;

function begin(name) {
  step = name;
  console.log(`\n== ${name}`);
}

function ok(what) {
  passed++;
  console.log(`   ok  ${what}`);
}

function check(condition, what, detail = "") {
  if (!condition) throw new Error(`${what}${detail ? `\n       ${detail}` : ""}`);
  ok(what);
}

async function tool(name, args, timeoutMs) {
  const result = await server.call(name, args, timeoutMs);
  if (result.isError) throw new Error(`${name} failed: ${textOf(result)}`);
  return result;
}

async function info() {
  return JSON.parse(textOf(await tool("vm_info", { vm: VM })));
}

// Under nested virtualization (a cloud runner, or Windows with Hyper-V on) a
// guest sometimes hangs in the first seconds of its boot and never recovers,
// while the same VM boots when reset. A hung boot shows a screen that has
// stopped; an installer that has come up changes its screen all the time. So
// a screen that stands still half a minute into a boot gets vm_reset: that
// early nothing has been written to the disk, and the installer starts again.
async function bootInstaller(attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    await sleep(30_000);
    const moving = await server.call("vm_wait_for_screen", { vm: VM, until: "changed", timeoutMs: 60_000, maxWidth: 320 }, 80_000);
    if (!moving.isError) return attempt;
    if (attempt === attempts) throw new Error(`the screen never changed, in ${attempts} boots`);
    console.log(`   ..  the screen stands still: resetting the VM (boot ${attempt + 1} of ${attempts})`);
    await tool("vm_reset", { vm: VM });
  }
}

// Guest Additions running, however long the installation takes to get there.
// The boot of the installed system can hang like the installer's, and there
// the screen tells nothing: a login prompt stands still too. So a guest that
// is `resetAfterMs` late gets vm_reset, and again every five minutes.
async function waitForAdditions(limitMs, resetAfterMs = Infinity) {
  for (const start = Date.now(); ; ) {
    const result = await server.call("vm_wait_for_guest_additions", { vm: VM, timeoutMs: 60_000 }, 80_000);
    if (!result.isError) return Math.round((Date.now() - start) / 1000);
    const state = (await info()).VMState;
    if (state !== "running") throw new Error(`the VM is ${state}, and Guest Additions have not run yet`);
    const waited = Date.now() - start;
    if (waited > limitMs) throw new Error(`no Guest Additions ${limitMs / 60_000} minutes on: ${textOf(result)}`);
    if (waited > resetAfterMs) {
      console.log(`   ..  no Guest Additions ${Math.round(waited / 60_000)} minutes on: resetting the VM`);
      await tool("vm_reset", { vm: VM });
      resetAfterMs = waited + 5 * 60_000;
    }
  }
}

async function main() {
  begin("vm_iso_info");
  const iso = JSON.parse(textOf(await tool("vm_iso_info", { iso: ISO }, 180_000)));
  check(iso.osTypeId && iso.unattendedInstall, `the ISO is ${iso.osTypeId} ${iso.version}, and can be installed unattended`, JSON.stringify(iso));
  const windows = iso.osTypeId.startsWith("Windows");
  const imageIndex = process.env.E2E_IMAGE_INDEX ? Number(process.env.E2E_IMAGE_INDEX) : undefined;
  if (windows) {
    check(iso.images.length > 0 && iso.images.every((i) => Number.isInteger(i.index) && i.name), `with ${iso.images.length} edition(s) to choose from`);
  }
  const ostypes = JSON.parse(textOf(await tool("vm_list_ostypes")));
  check(ostypes.some((t) => t.id === iso.osTypeId), "its osTypeId is one that vm_create takes");
  const notAnIso = await server.call("vm_iso_info", { iso: fileURLToPath(import.meta.url) }, 180_000);
  check(notAnIso.isError && textOf(notAnIso).includes("does not recognise an operating system"), "a file that is no installer is an error that says so");

  begin("vm_create, vm_unattended_install");
  // One CPU: where VirtualBox runs on top of Hyper-V, a guest with more
  // sometimes hangs in the first seconds of its boot.
  await tool("vm_create", { name: VM, osTypeId: iso.osTypeId, cpus: Number(process.env.E2E_CPUS || 1) });
  const vmDir = dirname((await info()).CfgFile);
  const install = {
    vm: VM,
    iso: ISO,
    username: USER,
    password: PASSWORD,
    hostname: `${HOST}.example.com`,
    ...(imageIndex ? { imageIndex } : {}),
    // The second one shortens a Debian installation, to 9 to 15 minutes in CI
    // from 23, and leaves the desktop in all the same. Windows ignores it.
    args: ["--time-zone=Europe/Berlin", "--package-selection-adjustment=minimal"],
  };
  const started = textOf(await tool("vm_unattended_install", install, 300_000));
  const what = [iso.osTypeId, iso.version].filter(Boolean).join(" ");
  check(started.startsWith(`Unattended installation of ${what} started on "${VM}".`), "the installation starts, and says what it installs", started);
  if (windows) {
    const image = iso.images.find((i) => i.index === (imageIndex ?? 1));
    check(image && started.includes(`Image ${image.index}: ${image.name}.`), `the edition is the one asked for: ${image?.name}`, started);
  }
  check(!started.includes(PASSWORD), "without repeating the password");
  check(started.includes("Then restart the guest once") === windows, "and says whether the guest will need a restart at the end");
  check((await info()).VMState === "running", "the VM is running");
  const again = await server.call("vm_unattended_install", install, 300_000);
  check(again.isError && textOf(again).includes("is currently running"), "a VM that is running is refused, in VirtualBox's words", textOf(again));

  begin("the installation, with nobody at the keyboard");
  const boots = await bootInstaller();
  ok(`the installer is up${boots > 1 ? `, at boot ${boots}` : ""}`);
  // Windows restarts several times on its way and is left alone: only a
  // Linux guest is known to hang, and Debian is there in 9 to 15 minutes.
  const seconds = await waitForAdditions(60 * 60_000, windows ? undefined : 30 * 60_000);
  ok(`Guest Additions run ${Math.round(seconds / 60)} minutes later`);
  if (windows) {
    // As the tool's answer says: Windows takes no command before this.
    await tool("vm_stop", { vm: VM, method: "acpipowerbutton", timeoutMs: 180_000 }, 200_000);
    await tool("vm_start", { vm: VM });
    await waitForAdditions(10 * 60_000);
    ok("and again after the restart a Windows guest needs");
  }

  begin("inside the guest: the account, the host name, the time zone");
  const creds = { username: USER, password: PASSWORD };
  // One command line, judged by its exit code: that comes back from every
  // host, which a command's output does not (VirtualBox 7.2.22 on Linux).
  // It is one argument: a "|" that is an argument of its own reaches the
  // first program of a Windows command line, not cmd.exe.
  const sh = (line) =>
    windows
      ? { executable: "C:\\Windows\\System32\\cmd.exe", args: ["/c", line] }
      : { executable: "/bin/sh", args: ["-c", line] };
  // Guest Additions report themselves running a little before they take a
  // command, so the first ones can fail with a session error.
  let ran;
  for (const deadline = Date.now() + 180_000; ; ) {
    ran = await server.call("vm_guest_exec", { vm: VM, ...sh(windows ? "ver" : "true"), ...creds });
    if (!ran.isError || Date.now() > deadline) break;
    await sleep(5_000);
  }
  check(!ran.isError, "a command runs as the account the installation created, with its password", textOf(ran));
  const holds = async (line) => !(await server.call("vm_guest_exec", { vm: VM, ...sh(line), ...creds })).isError;
  if (windows) {
    // findstr /l: the words as they are, where a backslash would otherwise escape.
    check(await holds(`whoami | findstr /i /x /l ${HOST}\\${USER}`), `the guest calls itself ${HOST}, and the account ${USER}`);
    check(await holds(`net localgroup Administrators | findstr /i /x /l ${USER}`), "the account is an administrator");
    check(await holds("tzutil /g | findstr /b /l W."), "the time zone is the one asked for (W. Europe Standard Time)");
  } else {
    check(await holds(`test "$(id -un)" = ${USER} && test "$(hostname)" = ${HOST}`), `the guest calls itself ${HOST}, and the account ${USER}`);
    check(await holds("readlink /etc/localtime | grep -q Europe/Berlin"), "the time zone is the one asked for");
  }
  const wrong = await server.call("vm_guest_exec", { vm: VM, ...sh(windows ? "ver" : "true"), username: USER, password: "not-" + PASSWORD });
  check(wrong.isError, "another password is refused");

  begin("vm_delete");
  await tool("vm_stop", { vm: VM, method: "poweroff" });
  const answerFiles = () => (existsSync(vmDir) ? readdirSync(vmDir).filter((n) => n.startsWith("Unattended-")) : []);
  check(answerFiles().length > 0, "the VM's folder holds the installer's answer files, the password in them");
  await tool("vm_delete", { vm: VM, deleteFiles: true });
  check(answerFiles().length === 0, "deleted, the VM leaves none of them behind", answerFiles().join(", "));
}

let failed = false;
try {
  await main();
  console.log(`\nALL PASS: ${passed} checks against VM ${VM}`);
} catch (err) {
  failed = true;
  console.error(`\nFAILED in "${step}": ${err.message}`);
  if (!process.env.E2E_KEEP) {
    await server.call("vm_stop", { vm: VM, method: "poweroff" }).catch(() => {});
    await sleep(3_000);
    await server.call("vm_delete", { vm: VM, deleteFiles: true }).catch(() => {});
  } else {
    console.error(`VM ${VM} kept for inspection: its account is ${USER}, and the password is in the answer file in its folder`);
  }
} finally {
  server.close();
}
process.exit(failed ? 1 : 0);
