import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { vboxManage, parseMachineReadable, formatError } from "../vbox.js";
import { config } from "../types.js";
import { scaledSize, withDisplay, type Display, type Size } from "../webservice.js";

type Content = { type: "image"; data: string; mimeType: string } | { type: "text"; text: string };

export const maxWidthSchema = z.number().int().min(64).max(8192).optional();

// The width and height a PNG file states in its header.
export function pngSize(png: Buffer): Size | undefined {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.toString("latin1", 12, 16) !== "IHDR") return undefined;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

// What the caller is told beside the picture: its size, which is the unit of
// every mouse coordinate, and how to click on a picture that was scaled.
export function describeScreenshot(image: Size, screen: Size, maxWidth?: number): string {
  const size = `${image.width}x${image.height}`;
  if (image.width === screen.width && image.height === screen.height) {
    return `Screenshot: ${size} pixels. Mouse coordinates are pixels of this image, (0, 0) at the top left.`;
  }
  return (
    `Screenshot: ${size} pixels, scaled down from a ${screen.width}x${screen.height} screen. ` +
    `To click on something in it, give the mouse tool the pixel in this image and maxWidth ${maxWidth}.`
  );
}

function shown(png: Buffer, text: string): Content[] {
  return [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }, { type: "text", text }];
}

async function captureScaled(display: Display, maxWidth: number): Promise<Content[]> {
  const screen = await display.size();
  const image = scaledSize(screen, maxWidth);
  return shown(await display.capture(image, "PNG"), describeScreenshot(image, screen, maxWidth));
}

// A screenshot as tool content: the picture and a line about it. Full size it
// comes from VBoxManage; scaled it comes from the web service, which does
// the scaling inside VirtualBox.
export async function screenshotContent(vm: string, maxWidth?: number): Promise<Content[]> {
  if (maxWidth) return withDisplay(vm, (display) => captureScaled(display, maxWidth));
  const filepath = join(config.screenshotDir, `screenshot_${Date.now()}.png`);
  await vboxManage("controlvm", vm, "screenshotpng", filepath);
  const png = await readFile(filepath);
  await unlink(filepath).catch(() => {});
  const size = pngSize(png);
  return shown(png, size ? describeScreenshot(size, size) : "Screenshot.");
}

// The share of pixels that differ between two pictures of the same size,
// each four bytes a pixel. A channel has to move by more than CHANNEL_NOISE
// to count. Pictures of different sizes differ everywhere: the screen
// changed its resolution.
const CHANNEL_NOISE = 24;
export function differingShare(a: Buffer, b: Buffer): number {
  if (a.length !== b.length) return 1;
  if (a.length === 0) return 0;
  let differing = 0;
  for (let i = 0; i + 3 < a.length; i += 4) {
    if (
      Math.abs(a[i] - b[i]) > CHANNEL_NOISE ||
      Math.abs(a[i + 1] - b[i + 1]) > CHANNEL_NOISE ||
      Math.abs(a[i + 2] - b[i + 2]) > CHANNEL_NOISE
    ) {
      differing++;
    }
  }
  return differing / (a.length / 4);
}

// The screen is watched at this width. Small enough that a picture takes a
// few milliseconds, large enough to tell a typed word from a blinking cursor.
// Measured on a 1024x768 text console: the cursor is 0.004 % of the picture,
// two typed characters 0.02 %, a line of 62 characters 0.5 %.
const WATCH_WIDTH = 320;
const WATCH_POLL_MS = 250;

export interface WatchOptions {
  until: "stable" | "changed";
  stableMs: number;
  timeoutMs: number;
  tolerancePercent: number;
}

// Watches the screen until it has stopped changing for stableMs, or until it
// no longer looks as it did at the start. Resolves to how long that took, or
// to undefined when the time ran out first.
export async function watchScreen(
  display: Display,
  { until, stableMs, timeoutMs, tolerancePercent }: WatchOptions,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = Date.now,
): Promise<number | undefined> {
  const look = async () => display.capture(scaledSize(await display.size(), WATCH_WIDTH), "RGBA");
  const differs = (a: Buffer, b: Buffer) => differingShare(a, b) * 100 > tolerancePercent;
  const start = now();
  let reference = await look();
  let since = start;
  while (now() - start < timeoutMs) {
    await sleep(WATCH_POLL_MS);
    const current = await look();
    if (until === "changed") {
      if (differs(reference, current)) return now() - start;
    } else if (differs(reference, current)) {
      reference = current;
      since = now();
    } else if (now() - since >= stableMs) {
      return now() - start;
    }
  }
  return undefined;
}

export function registerDisplayTools(server: McpServer) {
  server.tool(
    "vm_screenshot",
    "Take a screenshot of the VM display. Returns the image and its size in pixels: mouse coordinates are pixels of that image. Use this in a vision loop during OS installation: screenshot → analyze → send input → repeat. The input tools can return a screenshot themselves (screenshotAfterMs), and vm_wait_for_screen returns one when the screen has settled.",
    {
      vm: z.string().describe("VM name or UUID"),
      maxWidth: maxWidthSchema.describe("Scale the image down to at most this many pixels wide, keeping its proportions. A smaller image is cheaper to read, and an image larger than the model accepts is scaled down on its way there without a word, which puts every click in the wrong place. Pass the same maxWidth to the mouse tools with coordinates read from the scaled image. Omit for the screen's own size."),
    },
    { title: "Take a screenshot", readOnlyHint: true, openWorldHint: false },
    async ({ vm, maxWidth }) => ({ content: await screenshotContent(vm, maxWidth) }),
  );

  server.tool(
    "vm_wait_for_screen",
    "Wait until the VM's screen stops changing, or until it changes, then return a screenshot. Use it instead of guessing a delay: after a click or a key press wait for 'stable' and the next screen has finished drawing; during a long step with a still screen (copying files, a reboot) wait for 'changed'.",
    {
      vm: z.string().describe("VM name or UUID"),
      until: z.enum(["stable", "changed"]).default("stable").describe("'stable': the screen has not changed for stableMs. 'changed': the screen no longer looks as it did when this call started."),
      stableMs: z.number().int().min(250).max(60000).default(1000).describe("For 'stable': how long in ms the screen has to stay the same. Raise it for screens that draw in bursts, such as a desktop that is still loading."),
      timeoutMs: z.number().int().min(250).default(30000).describe("Give up after this many ms. The answer is then an error, with a screenshot of the screen as it is. Many clients give up on a call after 60 s: for a longer wait, call again."),
      tolerancePercent: z.number().min(0).max(100).default(0.02).describe("Share of the screen, in percent, that may differ and still count as the same. The default ignores a blinking text cursor and notices a typed word or a clock that ticks over. Raise it for a desktop with something that keeps moving, such as a spinner."),
      maxWidth: maxWidthSchema.describe("Scale the returned screenshot down to at most this many pixels wide, as in vm_screenshot."),
    },
    { title: "Wait for the screen", readOnlyHint: true, openWorldHint: false },
    async ({ vm, until, stableMs, timeoutMs, tolerancePercent, maxWidth }) => {
      try {
        const took = await withDisplay(vm, (display) => watchScreen(display, { until, stableMs, timeoutMs, tolerancePercent }));
        const picture = await screenshotContent(vm, maxWidth);
        if (took === undefined) {
          const what = until === "stable" ? `The screen was still changing after ${timeoutMs} ms` : `The screen did not change in ${timeoutMs} ms`;
          return { content: [{ type: "text" as const, text: `${what}. This is the screen now.` }, ...picture], isError: true };
        }
        const what = until === "stable" ? `The screen has been still for ${stableMs} ms` : "The screen changed";
        return { content: [{ type: "text" as const, text: `${what}, ${took} ms after the call.` }, ...picture] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `Could not watch the screen: ${formatError(e)}` }], isError: true };
      }
    },
  );

  server.tool(
    "vm_screen_info",
    "Get VM display resolution and settings",
    { vm: z.string().describe("VM name or UUID") },
    { title: "Show screen resolution", readOnlyHint: true, openWorldHint: false },
    async ({ vm }) => {
      const output = await vboxManage("showvminfo", vm, "--machinereadable");
      const info = parseMachineReadable(output);

      // VideoMode format: "720,400,0"@0,0 1  (width,height,bpp @ x,y screen)
      const videoMode = info["VideoMode"] || "";
      const resMatch = videoMode.match(/(\d+),(\d+),(\d+)/);
      const screenInfo = {
        width: resMatch?.[1] || "unknown",
        height: resMatch?.[2] || "unknown",
        bpp: resMatch?.[3] || "unknown",
        vram: info["vram"] || info["VRAMSize"],
        graphicsController: info["graphicscontroller"] || info["GraphicsControllerType"],
        monitors: info["monitorcount"],
      };
      return { content: [{ type: "text", text: JSON.stringify(screenInfo, null, 2) }] };
    },
  );
}
