#!/usr/bin/env node
// End-to-end: every tool that can run against a Linux guest, called through
// MCP against a real VirtualBox and a VM that really boots. The unit tests
// mock VBoxManage; this is the proof the tools work.
//
// It needs VirtualBox on this machine and a bootable Linux disk image with a
// user that has passwordless sudo and accepts an SSH key:
//
//   E2E_DISK      disk image to boot (VDI, VMDK, VHD). Cloned, never modified.
//   E2E_USER      user inside the guest
//   E2E_KEY       path to that user's SSH private key
//   E2E_SEED      optional cloud-init seed ISO, for an image not yet set up
//   E2E_PASSWORD  optional: also test SSH password login with it
//   E2E_OSTYPE    VirtualBox OS type (default Ubuntu_64)
//   E2E_MAC       optional MAC address for the VM, for an image whose network
//                 settings are tied to the card it was installed with
//   E2E_KEEP      set to keep the VM when the run fails
//   E2E_GUEST_STDOUT  "optional" where the host loses the output of guest commands
//                 (VirtualBox 7.2.22 on Linux): report it instead of failing
//
// The guest needs internet access to install its Guest Additions service.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { startServer, textOf } from "./mcp-client.mjs";

const run = promisify(execFile);

const DISK = process.env.E2E_DISK;
const USER = process.env.E2E_USER;
const KEY_PATH = process.env.E2E_KEY;
const SEED = process.env.E2E_SEED;
const SSH_PASSWORD = process.env.E2E_PASSWORD;
const OSTYPE = process.env.E2E_OSTYPE || "Ubuntu_64";
const MAC = process.env.E2E_MAC;
if (!DISK || !USER || !KEY_PATH) {
  console.error("set E2E_DISK, E2E_USER and E2E_KEY (see the top of this file)");
  process.exit(2);
}

const VM = `mcp-e2e-${randomBytes(3).toString("hex")}`;
// The other VMs this test makes, for a failed run to remove.
const extras = [];
const SSH_PORT = 42000 + Math.floor(Math.random() * 500);
// Set inside the guest by this test, for Guest Additions logins, which
// VirtualBox refuses for an account without a password.
const GUEST_PASSWORD = process.env.E2E_GUEST_PASSWORD || "E2e-" + randomBytes(6).toString("hex");
const privateKey = readFileSync(KEY_PATH, "utf8");
const work = mkdtempSync(join(tmpdir(), "mcp-e2e-"));
// For the two VBoxManage calls this test makes itself, to clone the boot disk
// and to export an appliance: found the same way the server finds it.
const vboxManagePath =
  process.env.VBOXMANAGE_PATH ||
  [
    join(process.env.PROGRAMFILES || "C:/Program Files", "Oracle", "VirtualBox", "VBoxManage.exe"),
    "/usr/bin/VBoxManage",
    "/usr/local/bin/VBoxManage",
  ].find((p) => existsSync(p)) ||
  "VBoxManage";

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

// Calls a tool and fails the run if the tool reports an error.
async function tool(name, args, timeoutMs) {
  const result = await server.call(name, args, timeoutMs);
  if (result.isError) throw new Error(`${name} failed: ${textOf(result)}`);
  return result;
}

// The image in a tool result, as the bytes of a PNG file.
function pngOf(result) {
  const image = result.content.find((c) => c.type === "image");
  if (!image) throw new Error(`no image in the result: ${textOf(result)}`);
  return Buffer.from(image.data, "base64");
}

// The compressed pixel data of a PNG, inflated: the same for two pictures
// only if they show the same thing. Throws on a file that is cut short.
function rawPixels(png) {
  const chunks = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") chunks.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  return inflateSync(Buffer.concat(chunks));
}

function decodes(png) {
  try {
    return rawPixels(png).length > 0;
  } catch {
    return false;
  }
}

async function info(vm = VM) {
  return JSON.parse(textOf(await tool("vm_info", { vm })));
}

// One command in the guest over SSH, through the tool under test. Returns the
// exit code and stdout; a connection that fails comes back as code null.
async function ssh(command, { timeoutMs = 30_000, auth = { privateKey } } = {}) {
  const result = await server.call(
    "vm_exec_ssh",
    { port: SSH_PORT, username: USER, command, timeoutMs, ...auth },
    timeoutMs + 15_000,
  );
  const text = textOf(result);
  const code = text.match(/^Exit code: (\d+)/m);
  const stdout = text.match(/stdout:\n([\s\S]*?)(?:\nstderr:\n|$)/);
  return { code: result.isError || !code ? null : Number(code[1]), stdout: stdout ? stdout[1].trim() : "", text };
}

async function sshOK(command, options) {
  const r = await ssh(command, options);
  if (r.code !== 0) throw new Error(`guest command failed: ${command}\n       ${r.text}`);
  return r.stdout;
}

async function waitForSSH(timeoutMs = 300_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await ssh("true", { timeoutMs: 8_000 });
    if (r.code === 0) return Math.round((Date.now() - start) / 1000);
    await sleep(3_000);
  }
  throw new Error(`the guest did not answer on SSH within ${timeoutMs / 1000}s`);
}

// Waits for a guest that has just been started. Under nested virtualization
// (a cloud runner, or Windows with Hyper-V on) a Linux guest sometimes stops
// in the first seconds of its boot with its clock standing still, and never
// recovers, while the same VM boots when restarted. So a guest that is not up
// in time gets vm_reset, as a person watching it would give it.
async function waitForBoot(attempts = 4, perAttemptMs = 100_000) {
  const start = Date.now();
  for (let attempt = 1; ; attempt++) {
    try {
      await waitForSSH(perAttemptMs);
      return Math.round((Date.now() - start) / 1000);
    } catch (err) {
      if (attempt === attempts) throw new Error(`${err.message}, after ${attempts} boots`);
      console.log(`   ..  no SSH after ${perAttemptMs / 1000}s: resetting the VM (boot ${attempt + 1} of ${attempts})`);
      await tool("vm_reset", { vm: VM });
    }
  }
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function main() {
  begin("vm_list_ostypes, vm_create, vm_info, vm_list");
  const ostypes = JSON.parse(textOf(await tool("vm_list_ostypes")));
  check(ostypes.some((t) => t.id === OSTYPE), `${OSTYPE} is among the ${ostypes.length} OS types`);
  // One CPU: where VirtualBox runs on top of Hyper-V, a Linux guest with more
  // sometimes hangs in the first seconds of its boot.
  await tool("vm_create", { name: VM, osTypeId: OSTYPE, memoryMB: 2048, cpus: 1, diskSizeMB: 4096 });
  let vm = await info();
  check(vm.memory === "2048" && vm.cpus === "1", "created with the memory and CPUs asked for");
  check(vm.hidpointing === "usbtablet", "created with a USB tablet for absolute mouse input");
  let listed = JSON.parse(textOf(await tool("vm_list"))).find((v) => v.name === VM);
  check(listed?.state === "poweroff", "listed, powered off");

  begin("vm_modify");
  await tool("vm_modify", { vm: VM, args: ["--memory", "1536", "--description", "mcp-virtualbox e2e"] });
  check((await info()).memory === "1536", "memory changed");
  if (MAC) {
    await tool("vm_modify", { vm: VM, args: ["--macaddress1", MAC] });
    check((await info()).macaddress1 === MAC.toUpperCase(), "network card address set");
  }

  begin("vm_attach_media: boot disk and seed");
  const disk = join(vm.CfgFile.replace(/[/\\][^/\\]+$/, ""), "boot.vdi");
  await run(vboxManagePath, ["clonemedium", "disk", DISK, disk, "--format", "VDI"], { maxBuffer: 1 << 24 });
  await tool("vm_attach_media", { vm: VM, storagectl: "SATA", port: 0, type: "hdd", medium: disk });
  vm = await info();
  check(vm["SATA-0-0"] === disk, "cloned disk attached as the boot disk");
  if (SEED) {
    await tool("vm_attach_media", { vm: VM, storagectl: "IDE", port: 0, type: "dvddrive", medium: SEED });
    check((await info())["IDE-0-0"] === SEED, "seed ISO in the DVD drive");
  }
  // The Guest Additions ISO of this very VirtualBox, for installing in the
  // guest later: additions and host have to be the same version to talk.
  await tool("vm_attach_media", { vm: VM, storagectl: "IDE", port: 1, type: "dvddrive", medium: "additions" });
  check(/VBoxGuestAdditions\.iso$/i.test((await info())["IDE-1-0"] ?? ""), "the Guest Additions ISO attached by the name 'additions'");

  begin("vm_add_nat_port_forward");
  await tool("vm_add_nat_port_forward", { vm: VM, name: "ssh", hostPort: SSH_PORT, guestPort: 22 });
  check(Object.values(await info()).some((v) => v === `ssh,tcp,,${SSH_PORT},,22`), `host port ${SSH_PORT} forwarded to guest port 22`);

  begin("vm_snapshot: take, list");
  await tool("vm_snapshot", { vm: VM, action: "take", snapshotName: "fresh" });
  check(textOf(await tool("vm_snapshot", { vm: VM, action: "list" })).includes('SnapshotName="fresh"'), "snapshot listed");

  begin("vm_start, vm_exec_ssh");
  await tool("vm_start", { vm: VM, headless: true });
  listed = JSON.parse(textOf(await tool("vm_list"))).find((v) => v.name === VM);
  check(listed?.state === "running", "listed as running");
  const bootSeconds = await waitForBoot();
  ok(`guest answers on SSH with the key after ${bootSeconds}s`);
  check((await sshOK("uname -s")) === "Linux", "a command's output comes back");
  const failing = await ssh("exit 7");
  check(failing.code === 7, "a command's exit code comes back");
  check((await ssh("true", { auth: { privateKeyPath: KEY_PATH } })).code === 0, "the key is also accepted as a file path");
  const refused = await ssh("true", { timeoutMs: 8_000, auth: { password: "not-the-password" } });
  check(refused.code === null && /error|timeout/i.test(refused.text), "a wrong password is an error, not a hang");
  if (SSH_PASSWORD) {
    check((await ssh("true", { auth: { password: SSH_PASSWORD } })).code === 0, "password login works");
  }

  begin("vm_screenshot, vm_screen_info");
  const shown = await tool("vm_screenshot", { vm: VM });
  const shot = shown.content[0];
  const png = Buffer.from(shot.data, "base64");
  check(shot.type === "image" && shot.mimeType === "image/png", "returns an image");
  check(png.subarray(1, 4).toString() === "PNG" && png.length > 1000, `a real PNG, ${png.length} bytes`);
  const screen = JSON.parse(textOf(await tool("vm_screen_info", { vm: VM })));
  check(Number(screen.width) >= 640 && Number(screen.height) >= 400, `resolution reported: ${screen.width}x${screen.height}`);
  check(png.readUInt32BE(16) === Number(screen.width) && png.readUInt32BE(20) === Number(screen.height), "the screenshot is that size");
  check(textOf(shown).startsWith(`Screenshot: ${screen.width}x${screen.height} pixels.`), "and says so beside the image");
  // Half the screen's width, so the mouse checks below know what to expect.
  const HALF = Math.floor(Number(screen.width) / 2);
  const scaled = await tool("vm_screenshot", { vm: VM, maxWidth: HALF });
  const small = pngOf(scaled);
  const smallHeight = Math.round((Number(screen.height) * HALF) / Number(screen.width));
  check(small.readUInt32BE(16) === HALF && small.readUInt32BE(20) === smallHeight, `maxWidth ${HALF} returns a ${HALF}x${smallHeight} image`);
  check(
    textOf(scaled).includes(`scaled down from a ${screen.width}x${screen.height} screen`) && textOf(scaled).includes(`maxWidth ${HALF}`),
    "and says what it was scaled from and how to click on it",
  );
  check(decodes(small), "the scaled image is a whole PNG");

  begin("vm_keyboard_type, vm_keyboard_scancode");
  // With the login prompt out of the way, a reader on the console receives
  // exactly what is typed.
  await sshOK("sudo systemctl stop getty@tty1");
  const line = "typed-by-mcp-" + randomBytes(4).toString("hex");
  const reader = ssh("sudo sh -c 'timeout 25 head -n1 < /dev/tty1'", { timeoutMs: 40_000 });
  await sleep(3_000);
  await tool("vm_keyboard_type", { vm: VM, text: line });
  await tool("vm_keyboard_scancode", { vm: VM, keys: "enter" });
  check((await reader).stdout === line, "the guest console received the typed line and the Enter");
  const long = "0123456789abcdefghijklmnopqrstuvwxyz".repeat(8);
  const longReader = ssh("sudo sh -c 'timeout 40 head -n1 < /dev/tty1'", { timeoutMs: 55_000 });
  await sleep(3_000);
  await tool("vm_keyboard_type", { vm: VM, text: long });
  await tool("vm_keyboard_scancode", { vm: VM, keys: "enter" });
  check((await longReader).stdout === long, `${long.length} characters arrive with none dropped`);
  const shifted = ssh("sudo sh -c 'timeout 25 head -n1 < /dev/tty1'", { timeoutMs: 40_000 });
  await sleep(3_000);
  await tool("vm_keyboard_scancode", { vm: VM, keys: "shift+a" });
  await tool("vm_keyboard_scancode", { vm: VM, keys: "b", count: 3 });
  await tool("vm_keyboard_scancode", { vm: VM, raw: "1c 9c" });
  check((await shifted).stdout === "Abbb", "a combo, a repeated key and raw scancodes arrive as typed");
  const bad = await server.call("vm_keyboard_scancode", { vm: VM, keys: "no-such-key" });
  check(bad.isError && textOf(bad).includes("Available keys"), "an unknown key is refused with the list of known ones");

  begin("vm_wait_for_screen, screenshotAfterMs");
  // A console nobody has open echoes nothing, so something holds it open and
  // throws away what it reads: the screen then changes when a tool types and
  // at no other time.
  const holder = ssh("sudo sh -c 'timeout 30 cat < /dev/tty1 > /dev/null'", { timeoutMs: 45_000 });
  await sleep(3_000);
  const still = await tool("vm_wait_for_screen", { vm: VM });
  check(/^The screen has been still for 1000 ms, \d+ ms after the call\./.test(textOf(still)), "a quiet screen is stable");
  check(pngOf(still).readUInt32BE(16) === Number(screen.width), "and comes back as a screenshot");
  const unchanged = await server.call("vm_wait_for_screen", { vm: VM, until: "changed", timeoutMs: 2_000 });
  check(unchanged.isError && textOf(unchanged).includes("did not change in 2000 ms"), "waiting for a change on a quiet screen runs out of time, as an error");
  check(pngOf(unchanged).length > 1000, "that still shows the screen");
  const typedAt = Date.now();
  const waiting = tool("vm_wait_for_screen", { vm: VM, until: "changed", timeoutMs: 20_000, maxWidth: HALF });
  await sleep(2_000);
  await tool("vm_keyboard_type", { vm: VM, text: "a line that changes the screen ".repeat(2) });
  const changed = await waiting;
  const took = Number(/changed, (\d+) ms after/.exec(textOf(changed))?.[1]);
  check(took >= 1_500 && took < Date.now() - typedAt, `a typed line is a change, noticed ${took} ms into the wait`);
  check(pngOf(changed).readUInt32BE(16) === HALF, "its screenshot is scaled when asked");
  const settled = await tool("vm_wait_for_screen", { vm: VM, stableMs: 500 });
  check(textOf(settled).includes("still for 500 ms"), "and the screen settles again afterwards");
  const before = rawPixels(pngOf(settled));
  const after = await tool("vm_keyboard_type", { vm: VM, text: "#".repeat(60), screenshotAfterMs: 500 });
  check(textOf(after).startsWith("Typed 60 characters."), "an input tool asked for a screenshot still says what it did");
  check(!before.equals(rawPixels(pngOf(after))), "and the screenshot it returns shows what was typed");
  await tool("vm_keyboard_scancode", { vm: VM, keys: "enter" });
  await holder;

  begin("vm_mouse_click, vm_mouse_move, vm_mouse_scroll, vm_mouse_drag");
  // The guest reads its own input device, so each tool is checked by the
  // events that actually arrived: position, button, wheel.
  await sshOK(`cat > /tmp/events.py <<'PY'
import glob, select, struct, sys, time
# Absolute positions and buttons arrive on the USB tablet, the wheel on the
# plain mouse beside it: listen to every pointing device the guest has.
names = [p for p in glob.glob("/sys/class/input/event*/device/name") if "Tablet" in open(p).read() or "Mouse" in open(p).read()]
devs = [open("/dev/input/" + p.split("/")[4], "rb", buffering=0) for p in names]
end = time.time() + float(sys.argv[1])
print("ready", flush=True)
while time.time() < end:
    for dev in select.select(devs, [], [], 0.2)[0]:
        _, _, kind, code, value = struct.unpack("llHHi", dev.read(24))
        if kind in (1, 2, 3):
            print(kind, code, value, flush=True)
PY`);
  // What the guest saw last, quoted when a check on it fails.
  let seen = "";
  const expect = (condition, what) => check(condition, what, condition ? "" : `events: ${seen}`);
  // Runs action while the guest records, and returns the events as
  // [type, code, value]: type 1 is a button, 2 the wheel, 3 a position.
  async function recorded(action) {
    const recording = ssh("sudo python3 /tmp/events.py 10", { timeoutMs: 40_000 });
    await sleep(3_000);
    await action();
    const out = await recording;
    if (out.code !== 0) throw new Error(`the guest could not record input events: ${out.text}`);
    const events = out.stdout.split("\n").slice(1).filter(Boolean).map((l) => l.split(" ").map(Number));
    seen = JSON.stringify(events);
    return events;
  }
  // The first mouse call also starts the web service, which takes seconds:
  // done here, so it does not eat into a recording.
  await tool("vm_mouse_move", { vm: VM, x: 10, y: 10 });
  const BTN = { left: 272, right: 273, middle: 274 };
  const presses = (events, button) => events.filter(([t, c, v]) => t === 1 && c === BTN[button] && v === 1).length;
  const releases = (events, button) => events.filter(([t, c, v]) => t === 1 && c === BTN[button] && v === 0).length;
  // The tablet reports positions on a 0..32767 scale across the screen.
  const last = (events, axis) => events.filter(([t, c]) => t === 3 && c === axis).map(([, , v]) => v).pop();
  const near = (value, pixel, size) => value !== undefined && Math.abs(value - (pixel * 32767) / size) < 32767 / size + 40;
  const width = Number(screen.width);
  const height = Number(screen.height);

  let events = await recorded(() => tool("vm_mouse_click", { vm: VM, x: 100, y: 200 }));
  expect(presses(events, "left") === 1 && releases(events, "left") === 1, "a click is one press and one release of the left button");
  expect(near(last(events, 0), 100, width) && near(last(events, 1), 200, height), "at the pixel asked for");
  events = await recorded(() => tool("vm_mouse_click", { vm: VM, x: 300, y: 150, button: "right" }));
  expect(presses(events, "right") === 1 && presses(events, "left") === 0, "a right click presses the right button only");
  events = await recorded(() => tool("vm_mouse_click", { vm: VM, x: 320, y: 160, button: "middle" }));
  expect(presses(events, "middle") === 1, "a middle click presses the middle button");
  events = await recorded(() => tool("vm_mouse_click", { vm: VM, x: 120, y: 120, doubleClick: true }));
  expect(presses(events, "left") === 2 && releases(events, "left") === 2, "a double click is two presses and two releases");

  events = await recorded(() => tool("vm_mouse_move", { vm: VM, x: 500, y: 400 }));
  expect(near(last(events, 0), 500, width) && near(last(events, 1), 400, height), "a move puts the pointer at the pixel asked for");
  expect(events.every(([t]) => t !== 1), "and presses nothing");

  events = await recorded(() => tool("vm_mouse_scroll", { vm: VM, clicks: 3 }));
  let wheel = events.filter(([t, c]) => t === 2 && c === 8).reduce((sum, [, , v]) => sum + v, 0);
  expect(wheel === -3, "scrolling down three notches turns the wheel three notches towards the user", `wheel total ${wheel}`);
  events = await recorded(() => tool("vm_mouse_scroll", { vm: VM, clicks: -2, x: 600, y: 300 }));
  wheel = events.filter(([t, c]) => t === 2 && c === 8).reduce((sum, [, , v]) => sum + v, 0);
  expect(wheel === 2, "scrolling up two notches turns it two the other way", `wheel total ${wheel}`);
  expect(near(last(events, 0), 600, width) && near(last(events, 1), 300, height), "after moving to the point given");
  const lopsided = await server.call("vm_mouse_scroll", { vm: VM, clicks: 1, x: 5 });
  expect(lopsided.isError, "an x without a y is refused");

  events = await recorded(() => tool("vm_mouse_drag", { vm: VM, fromX: 100, fromY: 100, toX: 400, toY: 300, steps: 6 }));
  const order = events.filter(([t, c]) => (t === 1 && c === BTN.left) || (t === 3 && c === 0));
  const pressAt = order.findIndex(([t, , v]) => t === 1 && v === 1);
  const releaseAt = order.findIndex(([t, , v]) => t === 1 && v === 0);
  const movesHeld = order.slice(pressAt + 1, releaseAt).filter(([t]) => t === 3).length;
  expect(pressAt >= 0 && releaseAt > pressAt, "a drag presses, then releases");
  expect(movesHeld >= 5, `with the pointer travelling while the button is held (${movesHeld} positions)`);
  expect(near(last(events, 0), 400, width) && near(last(events, 1), 300, height), "and ends at the pixel asked for");

  events = await recorded(() => tool("vm_mouse_click", { vm: VM, x: 100, y: 80, maxWidth: HALF }));
  expect(presses(events, "left") === 1, "a click given maxWidth still clicks once");
  expect(
    near(last(events, 0), 200.5, width) && near(last(events, 1), (80.5 * height) / smallHeight - 0.5, height),
    `at the screen pixel under pixel (100, 80) of a ${HALF}-wide screenshot`,
  );
  events = await recorded(() => tool("vm_mouse_drag", { vm: VM, fromX: 50, fromY: 50, toX: 150, toY: 100, steps: 4, maxWidth: HALF }));
  expect(near(last(events, 0), 300.5, width), "a drag given maxWidth ends at the scaled point too");
  const clickShot = await tool("vm_mouse_click", { vm: VM, x: 10, y: 10, maxWidth: HALF, screenshotAfterMs: 200 });
  check(pngOf(clickShot).readUInt32BE(16) === HALF, "a click asked for a screenshot returns one, scaled the same way");

  const noVM = await server.call("vm_mouse_click", { vm: "no-such-vm-" + VM, x: 1, y: 1 });
  check(noVM.isError && /no-such-vm|not find|Could not find/i.test(textOf(noVM)), "a VM that does not exist is an error that says so");

  begin("Guest Additions: vm_wait_for_guest_additions, vm_wait_for_network, vm_get_guest_ip");
  await sshOK(`echo '${USER}:${GUEST_PASSWORD}' | sudo chpasswd`);
  // Installed from the ISO attached before boot, so the additions match this
  // host's VirtualBox. A distribution's own package can be a major version
  // behind, and guest control between mismatched versions fails.
  await sshOK(
    "export DEBIAN_FRONTEND=noninteractive; sudo -E apt-get update -qq && " +
      "sudo -E apt-get install -y -qq gcc make perl bzip2 linux-headers-$(uname -r) >/dev/null",
    { timeoutMs: 600_000 },
  );
  await sshOK("sudo mkdir -p /mnt/additions && sudo mount -o ro /dev/disk/by-label/VBox_GAs_* /mnt/additions");
  // The installer exits 2 when it has built and installed everything and
  // only wants a reboot to load the new modules.
  // It also asks before replacing the additions modules a distribution
  // kernel already carries.
  const installed = await ssh("sudo sh -c 'yes | sh /mnt/additions/VBoxLinuxAdditions.run --nox11'", { timeoutMs: 600_000 });
  check(installed.code === 0 || installed.code === 2, "Guest Additions installed from the attached ISO", installed.text.slice(-600));
  await sshOK("sudo umount /mnt/additions");
  await tool("vm_stop", { vm: VM, method: "acpipowerbutton", timeoutMs: 90_000 }, 100_000);
  await tool("vm_start", { vm: VM });
  await waitForBoot();
  ok("the guest restarted with them");
  check(textOf(await tool("vm_wait_for_guest_additions", { vm: VM, timeoutMs: 180_000 }, 200_000)).includes("running"), "Guest Additions reported running");
  check(textOf(await tool("vm_wait_for_network", { vm: VM, timeoutMs: 120_000 }, 140_000)).includes("Guest IP: 10.0.2.15"), "network reported ready with the NAT address");
  check(JSON.parse(textOf(await tool("vm_get_guest_ip", { vm: VM }))).includes("10.0.2.15"), "guest IP read back");

  begin("vm_guest_exec, vm_guest_copy_to, vm_guest_copy_from");
  const creds = { username: USER, password: GUEST_PASSWORD };
  // Guest Additions report themselves running a little before they take a
  // command, so the first ones can fail with a session error.
  let ran;
  for (const deadline = Date.now() + 120_000; ; ) {
    ran = await server.call("vm_guest_exec", { vm: VM, executable: "/usr/bin/touch", args: ["/tmp/guest-exec-ran"], ...creds });
    if (!ran.isError || Date.now() > deadline) break;
    await sleep(5_000);
  }
  // Proven by what the command left behind in the guest, not by its output.
  check(!ran.isError && (await ssh("test -e /tmp/guest-exec-ran")).code === 0, "a command runs through Guest Additions", textOf(ran));
  await tool("vm_guest_exec", { vm: VM, executable: "/bin/cp", args: ["/etc/hostname", "/tmp/guest-exec-copy"], ...creds });
  check((await ssh("cmp /etc/hostname /tmp/guest-exec-copy")).code === 0, "arguments arrive separately, in order");
  // Its output. VirtualBox 7.2.22 on a Linux host often returns none for a
  // command that exits at once - from the tool and from a shell alike - so
  // there the missing output is reported and the run goes on.
  let uname = "";
  for (let attempt = 0; attempt < 5 && uname !== "Linux"; attempt++) {
    uname = textOf(await tool("vm_guest_exec", { vm: VM, executable: "/bin/uname", args: ["-s"], ...creds })).trim();
  }
  if (uname !== "Linux" && process.env.E2E_GUEST_STDOUT === "optional") {
    console.log("   !!  the command's output did not come back: this host's VirtualBox loses guest output");
    check(/^Exit code: 0\nNote: VirtualBox could not read this command's output/.test(uname) && uname.includes("vm_guest_copy_from"), "the tool says so, and what to do instead", uname);
  } else {
    check(uname === "Linux", "and its output comes back", `got "${uname}"`);
  }
  // A command that fails: its exit code, and what it printed before failing.
  const failed3 = await server.call("vm_guest_exec", { vm: VM, executable: "/bin/sh", args: ["-c", "echo to-out; echo to-err >&2; exit 3"], ...creds });
  check(failed3.isError && /^Exit code: 3$/m.test(textOf(failed3)), "a failing command's exit code comes back", textOf(failed3));
  if (!textOf(failed3).includes("to-out") && process.env.E2E_GUEST_STDOUT === "optional") {
    console.log("   !!  the failing command's output did not come back: this host's VirtualBox loses guest output");
  } else {
    check(textOf(failed3).includes("stdout:\nto-out\nstderr:\nto-err"), "with its stdout and its stderr", textOf(failed3));
  }
  const slow = await server.call("vm_guest_exec", { vm: VM, executable: "/bin/sleep", args: ["30"], timeoutMs: 3_000, ...creds });
  check(slow.isError && textOf(slow).includes("timed out"), "a command that outlives its timeout is reported as timed out", textOf(slow));
  const wrong = await server.call("vm_guest_exec", { vm: VM, executable: "/bin/true", username: USER, password: "wrong" });
  check(wrong.isError, "a wrong password is reported as an error");
  const payload = randomBytes(200_000);
  const hostFile = join(work, "payload.bin");
  writeFileSync(hostFile, payload);
  await tool("vm_guest_copy_to", { vm: VM, hostPath: hostFile, guestPath: "/tmp/", ...creds });
  check((await sshOK("sha256sum /tmp/payload.bin | cut -d' ' -f1")) === sha256(payload), "a file copied in arrives byte for byte");
  await sshOK("cp /tmp/payload.bin /tmp/back.bin");
  await tool("vm_guest_copy_from", { vm: VM, guestPath: "/tmp/back.bin", hostPath: work, ...creds });
  check(sha256(readFileSync(join(work, "back.bin"))) === sha256(payload), "and copied out again byte for byte");

  begin("vm_shared_folder_add, vm_shared_folder_remove");
  const shareDir = join(work, "share");
  mkdirSync(shareDir);
  writeFileSync(join(shareDir, "from-host.txt"), "from the host\n");
  await tool("vm_shared_folder_add", { vm: VM, name: "e2eshare", hostPath: shareDir, automount: false, transient: true });
  await sshOK("sudo mkdir -p /mnt/e2e && sudo mount -t vboxsf e2eshare /mnt/e2e");
  check((await sshOK("cat /mnt/e2e/from-host.txt")) === "from the host", "the guest reads a host file through the share");
  await sshOK("echo from the guest | sudo tee /mnt/e2e/from-guest.txt >/dev/null");
  check(readFileSync(join(shareDir, "from-guest.txt"), "utf8").trim() === "from the guest", "and the host reads what the guest wrote");
  await sshOK("sudo umount /mnt/e2e");
  await tool("vm_shared_folder_remove", { vm: VM, name: "e2eshare", transient: true });
  check((await ssh("sudo mount -t vboxsf e2eshare /mnt/e2e")).code !== 0, "after removal the share can no longer be mounted");

  begin("vm_pause, vm_resume");
  await tool("vm_pause", { vm: VM });
  check((await info()).VMState === "paused", "paused");
  check(JSON.parse(textOf(await tool("vm_list"))).find((v) => v.name === VM)?.state === "paused", "and listed as paused");
  check((await ssh("true", { timeoutMs: 6_000 })).code === null, "a paused guest does not answer");
  await tool("vm_resume", { vm: VM });
  check((await info()).VMState === "running", "running again");
  await waitForSSH(60_000);
  ok("and answers again");

  begin("vm_reset");
  await sshOK("touch /tmp/before-reset && sync");
  await tool("vm_reset", { vm: VM });
  await sleep(5_000);
  await waitForBoot();
  check((await ssh("test -e /tmp/before-reset")).code !== 0, "the guest came back from a fresh boot");

  begin("vm_stop, vm_snapshot: restore");
  await sshOK("touch ~/after-snapshot && sync");
  // vm_stop returns when the VM is off and unlocked: the restore that
  // follows at once would otherwise be refused.
  await tool("vm_stop", { vm: VM, method: "acpipowerbutton", timeoutMs: 90_000 }, 100_000);
  check((await info()).VMState === "poweroff", "the guest shut itself down on the ACPI power button, and vm_stop waited for it");
  await tool("vm_snapshot", { vm: VM, action: "restore", snapshotName: "fresh" });
  await tool("vm_start", { vm: VM });
  await waitForBoot();
  check((await ssh("test -e ~/after-snapshot")).code !== 0, "restoring the snapshot rolled the disk back");

  begin("vm_clone");
  // A full clone copies the disks, so it is made of a VM with a small, empty one.
  const SMALL = `${VM}-small`;
  await tool("vm_create", { name: SMALL, osTypeId: OSTYPE, memoryMB: 256, cpus: 1, diskSizeMB: 16 });
  extras.push(SMALL);
  const original = await info(SMALL);
  const full = JSON.parse(textOf(await tool("vm_clone", { vm: SMALL, name: `${SMALL}-copy` })));
  extras.push(full.name);
  let copy = await info(full.uuid);
  check(full.name === `${SMALL}-copy` && copy.name === full.name, "a clone is registered under the name asked for and the UUID returned");
  check(copy["SATA-0-0"] !== original["SATA-0-0"] && existsSync(copy["SATA-0-0"]), "a full clone has a disk file of its own");
  check(copy.macaddress1 !== original.macaddress1, "and a network card address of its own");
  await tool("vm_delete", { vm: full.uuid, deleteFiles: true });

  // A linked clone, of the guest that is running. A snapshot of a running VM
  // holds its memory too, so the clone does not boot: it carries on.
  const CLONE = `${VM}-clone`;
  const live = await server.call("vm_clone", { vm: VM, name: CLONE });
  check(live.isError && textOf(live).includes("is running: only a snapshot of it can be cloned"), "a running VM is not cloned as it is: the tool asks for a snapshot");
  const bootId = await sshOK("cat /proc/sys/kernel/random/boot_id");
  await tool("vm_snapshot", { vm: VM, action: "take", snapshotName: "running" });
  // The clone forwards the same host port, so the source makes way for it.
  await tool("vm_stop", { vm: VM, method: "poweroff" });
  check((await info()).VMState === "poweroff", "powered off");
  const linked = JSON.parse(textOf(await tool("vm_clone", { vm: VM, name: CLONE, snapshotName: "running", linked: true, keepMacs: true })));
  extras.push(CLONE);
  copy = await info(linked.uuid);
  check(copy.macaddress1 === vm.macaddress1, "asked to, a clone keeps the source's network card address");
  const layer = statSync(copy["SATA-0-0"]).size;
  const base = statSync(disk).size;
  check(layer < base / 10, `a linked clone's disk file holds only what differs: ${Math.ceil(layer / 1024)} KB beside the source's ${Math.round(base / 2 ** 20)} MB`);
  await tool("vm_start", { vm: CLONE });
  await waitForSSH(120_000);
  check((await sshOK("cat /proc/sys/kernel/random/boot_id")) === bootId, "started, a linked clone of the running guest answers on SSH, in the boot the snapshot was taken in");
  await tool("vm_stop", { vm: CLONE, method: "poweroff" });

  begin("vm_import");
  const appliance = join(work, "small.ova");
  await run(vboxManagePath, ["export", SMALL, "--output", appliance], { maxBuffer: 1 << 24 });
  const IMPORTED = `${VM}-imported`;
  const imported = JSON.parse(textOf(await tool("vm_import", { path: appliance, name: IMPORTED, cpus: 2, memoryMB: 384 })));
  extras.push(...imported.map((v) => v.name));
  check(imported.length === 1 && imported[0].name === IMPORTED, "an appliance is imported under the name asked for");
  let got = await info(imported[0].uuid);
  check(got.name === IMPORTED && got.cpus === "2" && got.memory === "384", "registered under the UUID returned, with the CPUs and memory asked for");
  check(existsSync(got["SATA-0-0"] ?? ""), "and with its disk");
  const taken = await server.call("vm_import", { path: appliance, name: IMPORTED });
  check(taken.isError && textOf(taken).includes("already exists"), "a name that is taken is refused");
  // SMALL still exists, so VirtualBox has to pick another name for its twin.
  const twins = JSON.parse(textOf(await tool("vm_import", { path: appliance })));
  extras.push(...twins.map((v) => v.name));
  check(twins.length === 1 && twins[0].name !== SMALL, `without a name, the one VirtualBox chose is returned: "${twins[0]?.name}"`);
  got = await info(twins[0].uuid);
  check(got.name === twins[0].name && got.cpus === "1" && got.memory === "256", "with the appliance's own CPUs and memory");
  for (const name of [twins[0].name, IMPORTED, SMALL]) await tool("vm_delete", { vm: name, deleteFiles: true });

  begin("vm_snapshot: delete");
  // "running" can go only when the clone made from it has.
  await tool("vm_delete", { vm: CLONE, deleteFiles: true });
  await tool("vm_snapshot", { vm: VM, action: "delete", snapshotName: "running" });
  await tool("vm_snapshot", { vm: VM, action: "delete", snapshotName: "fresh" });
  check(textOf(await tool("vm_snapshot", { vm: VM, action: "list" })) === "No snapshots.", "snapshots deleted");
  const missing = await server.call("vm_snapshot", { vm: VM, action: "restore" });
  check(missing.isError, "a snapshot action without a name is refused");

  begin("vm_delete");
  await tool("vm_delete", { vm: VM, deleteFiles: true });
  check(!JSON.parse(textOf(await tool("vm_list"))).some((v) => v.name === VM), "gone from the list");
  const gone = await server.call("vm_info", { vm: VM });
  check(gone.isError ?? textOf(gone).includes("VBOX_E_OBJECT_NOT_FOUND"), "asking about it is now an error");
}

let failed = false;
try {
  await main();
  console.log(`\nALL PASS: ${passed} checks against VM ${VM}`);
} catch (err) {
  failed = true;
  console.error(`\nFAILED in "${step}": ${err.message}`);
  if (!process.env.E2E_KEEP) {
    // A linked clone has to go before the VM it was cloned from.
    const all = [...extras.reverse(), VM];
    for (const vm of all) await server.call("vm_stop", { vm, method: "poweroff" }).catch(() => {});
    await sleep(3_000);
    for (const vm of all) await server.call("vm_delete", { vm, deleteFiles: true }).catch(() => {});
  } else {
    console.error(`VM ${VM} kept for inspection (ssh port ${SSH_PORT}, guest password ${GUEST_PASSWORD})`);
  }
} finally {
  server.close();
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
