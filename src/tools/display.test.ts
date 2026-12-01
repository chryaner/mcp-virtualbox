import { describe, it, expect, vi, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

vi.mock("../vbox.js", () => ({
  vboxManage: vi.fn(),
  parseMachineReadable: vi.fn(),
  formatError: vi.fn((e: unknown) => e instanceof Error ? e.message : String(e)),
}));

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(),
  unlink: vi.fn(),
}));

vi.mock("../webservice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../webservice.js")>()),
  withDisplay: vi.fn(),
}));

import { vboxManage, parseMachineReadable } from "../vbox.js";
import { readFile, unlink } from "node:fs/promises";
import { withDisplay, type Size } from "../webservice.js";
import { differingShare, pngSize, registerDisplayTools, watchScreen, type WatchOptions } from "./display.js";

const mockVboxManage = vi.mocked(vboxManage);
const mockParseMachineReadable = vi.mocked(parseMachineReadable);
const mockReadFile = vi.mocked(readFile);
const mockUnlink = vi.mocked(unlink);
const mockWithDisplay = vi.mocked(withDisplay);

let toolHandlers: Map<string, Function>;

beforeEach(() => {
  vi.resetAllMocks();
  mockUnlink.mockResolvedValue(undefined);
  const server = new McpServer({ name: "test", version: "1.0.0" }, { capabilities: { tools: {} } });
  toolHandlers = new Map();
  // @ts-ignore
  server.tool = (...args: unknown[]) => {
    toolHandlers.set(args[0] as string, args[args.length - 1] as Function);
  };
  registerDisplayTools(server);
});

function callTool(name: string, params: Record<string, unknown> = {}) {
  const handler = toolHandlers.get(name);
  if (!handler) throw new Error(`Tool ${name} not registered`);
  return handler(params);
}

// The first 24 bytes of a PNG file of that size, which is all pngSize reads.
function png(width: number, height: number): Buffer {
  const header = Buffer.alloc(24);
  header.writeUInt32BE(0x89504e47, 0);
  header.write("IHDR", 12, "latin1");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

// A screen of one size that always shows the same thing.
function fakeDisplay(size: Size) {
  return {
    size: vi.fn(async () => size),
    capture: vi.fn(async (asked: Size, format: "PNG" | "RGBA") =>
      format === "PNG" ? png(asked.width, asked.height) : Buffer.alloc(asked.width * asked.height * 4),
    ),
  };
}

function showing(display: ReturnType<typeof fakeDisplay>) {
  mockWithDisplay.mockImplementation(((_vm: string, fn: (d: typeof display) => unknown) => fn(display)) as typeof withDisplay);
}

describe("vm_screenshot", () => {
  it("returns base64 PNG image", async () => {
    mockVboxManage.mockResolvedValue("");
    const fakeImage = Buffer.from("fake-png-data");
    mockReadFile.mockResolvedValue(fakeImage);

    const result = await callTool("vm_screenshot", { vm: "TestVM" });
    expect(result.content[0].type).toBe("image");
    expect(result.content[0].mimeType).toBe("image/png");
    expect(result.content[0].data).toBe(fakeImage.toString("base64"));

    // Verify screenshotpng was called
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "screenshotpng", expect.any(String));
    // Verify temp file is cleaned up
    expect(mockUnlink).toHaveBeenCalled();
  });

  it("states the size, the unit of every mouse coordinate", async () => {
    mockVboxManage.mockResolvedValue("");
    mockReadFile.mockResolvedValue(png(1024, 768));
    const result = await callTool("vm_screenshot", { vm: "TestVM" });
    expect(result.content[1]).toEqual({
      type: "text",
      text: "Screenshot: 1024x768 pixels. Mouse coordinates are pixels of this image, (0, 0) at the top left.",
    });
    expect(mockWithDisplay).not.toHaveBeenCalled();
  });

  it("has VirtualBox scale the picture when asked for a width, and says how to click on it", async () => {
    const display = fakeDisplay({ width: 1920, height: 1080 });
    showing(display);
    const result = await callTool("vm_screenshot", { vm: "TestVM", maxWidth: 1280 });
    expect(display.capture).toHaveBeenCalledWith({ width: 1280, height: 720 }, "PNG");
    expect(result.content[0].type).toBe("image");
    expect(result.content[1].text).toBe(
      "Screenshot: 1280x720 pixels, scaled down from a 1920x1080 screen. " +
        "To click on something in it, give the mouse tool the pixel in this image and maxWidth 1280.",
    );
    expect(mockVboxManage).not.toHaveBeenCalled();
  });

  it("leaves a screen that already fits at its own size", async () => {
    const display = fakeDisplay({ width: 800, height: 600 });
    showing(display);
    const result = await callTool("vm_screenshot", { vm: "TestVM", maxWidth: 1280 });
    expect(display.capture).toHaveBeenCalledWith({ width: 800, height: 600 }, "PNG");
    expect(result.content[1].text).toMatch(/^Screenshot: 800x600 pixels\. Mouse coordinates/);
  });
});

describe("vm_screen_info", () => {
  it("parses VideoMode from showvminfo", async () => {
    mockVboxManage.mockResolvedValue('VideoMode="1024,768,32"@0,0 1\nvram=128\ngraphicscontroller="vboxsvga"\nmonitorcount=1\n');
    mockParseMachineReadable.mockReturnValue({
      VideoMode: '"1024,768,32"@0,0 1',
      vram: "128",
      graphicscontroller: "vboxsvga",
      monitorcount: "1",
    });

    const result = await callTool("vm_screen_info", { vm: "TestVM" });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.width).toBe("1024");
    expect(parsed.height).toBe("768");
    expect(parsed.bpp).toBe("32");
    expect(parsed.vram).toBe("128");
    expect(parsed.graphicsController).toBe("vboxsvga");
    expect(parsed.monitors).toBe("1");
  });

  it("returns unknown when VideoMode not available", async () => {
    mockVboxManage.mockResolvedValue('vram=128\n');
    mockParseMachineReadable.mockReturnValue({ vram: "128" });

    const result = await callTool("vm_screen_info", { vm: "TestVM" });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.width).toBe("unknown");
    expect(parsed.height).toBe("unknown");
  });
});

describe("vm_screenshot - error handling", () => {
  it("propagates error when VM is not running", async () => {
    mockVboxManage.mockRejectedValue(new Error("Machine is not running"));
    await expect(callTool("vm_screenshot", { vm: "TestVM" })).rejects.toThrow("Machine is not running");
  });
});

describe("pngSize", () => {
  it("reads the size from the header", () => {
    expect(pngSize(png(720, 400))).toEqual({ width: 720, height: 400 });
  });

  it("does not take something else for a PNG", () => {
    expect(pngSize(Buffer.from("fake-png-data"))).toBeUndefined();
    expect(pngSize(Buffer.alloc(64))).toBeUndefined();
  });
});

describe("differingShare", () => {
  const pixels = (...grey: number[]) => Buffer.from(grey.flatMap((g) => [g, g, g, 255]));

  it("is zero for the same picture", () => {
    expect(differingShare(pixels(0, 100, 255), pixels(0, 100, 255))).toBe(0);
  });

  it("counts the pixels that moved, not how far", () => {
    expect(differingShare(pixels(0, 0, 0, 0), pixels(255, 0, 0, 0))).toBe(0.25);
    expect(differingShare(pixels(0, 0, 0, 0), pixels(100, 100, 0, 0))).toBe(0.5);
  });

  it("ignores a channel that barely moved", () => {
    expect(differingShare(pixels(100, 100), pixels(110, 90))).toBe(0);
  });

  it("notices one channel moving alone", () => {
    expect(differingShare(Buffer.from([10, 10, 10, 255]), Buffer.from([10, 200, 10, 255]))).toBe(1);
  });

  it("takes a change of resolution for a change of everything", () => {
    expect(differingShare(pixels(0, 0), pixels(0, 0, 0))).toBe(1);
  });
});

describe("watchScreen", () => {
  // A screen that shows one frame per look, the last one from then on, and a
  // clock that only moves when the watcher sleeps.
  function watch(frames: number[], options: Partial<WatchOptions>) {
    let time = 0;
    let looks = 0;
    const display = {
      size: async () => ({ width: 320, height: 200 }),
      capture: async () => Buffer.alloc(320 * 200 * 4, frames[Math.min(looks++, frames.length - 1)]),
    };
    return watchScreen(
      display,
      { until: "stable", stableMs: 1000, timeoutMs: 10_000, tolerancePercent: 0.1, ...options },
      async (ms) => { time += ms; },
      () => time,
    );
  }

  it("calls a screen that never moves stable once stableMs have passed", async () => {
    expect(await watch([0], {})).toBe(1000);
  });

  it("starts counting again each time the screen changes", async () => {
    // Looks at 0, 250, 500, 750 ms: it changes at 500 and at 750, then stays.
    expect(await watch([0, 0, 200, 90], {})).toBe(1750);
  });

  it("gives up on a screen that keeps changing", async () => {
    const frames = Array.from({ length: 100 }, (_, i) => (i % 2) * 200);
    expect(await watch(frames, { timeoutMs: 3000 })).toBeUndefined();
  });

  it("reports the first change from how the screen looked at the start", async () => {
    expect(await watch([0, 0, 0, 200], { until: "changed" })).toBe(750);
  });

  it("gives up waiting for a change on a screen that stays the same", async () => {
    expect(await watch([0], { until: "changed", timeoutMs: 2000 })).toBeUndefined();
  });

  it("does not count what is within the tolerance", async () => {
    // One pixel in 64000 flickers: 0.0016 % of the screen.
    let looks = 0;
    let time = 0;
    const display = {
      size: async () => ({ width: 320, height: 200 }),
      capture: async () => {
        const frame = Buffer.alloc(320 * 200 * 4);
        if (looks++ % 2) frame.fill(255, 0, 4);
        return frame;
      },
    };
    const options = { until: "stable" as const, stableMs: 1000, timeoutMs: 5000, tolerancePercent: 0.1 };
    expect(await watchScreen(display, options, async (ms) => { time += ms; }, () => time)).toBe(1000);
    looks = 0;
    time = 0;
    expect(await watchScreen(display, { ...options, tolerancePercent: 0 }, async (ms) => { time += ms; }, () => time)).toBeUndefined();
  });

  it("looks at the screen scaled down", async () => {
    const display = fakeDisplay({ width: 1920, height: 1080 });
    let time = 0;
    await watchScreen(display, { until: "stable", stableMs: 250, timeoutMs: 1000, tolerancePercent: 0.1 }, async (ms) => { time += ms; }, () => time);
    expect(display.capture).toHaveBeenCalledWith({ width: 320, height: 180 }, "RGBA");
  });
});

describe("vm_wait_for_screen", () => {
  const defaults = { vm: "TestVM", until: "stable", stableMs: 250, timeoutMs: 250, tolerancePercent: 0.1 };

  beforeEach(() => {
    showing(fakeDisplay({ width: 640, height: 480 }));
    mockVboxManage.mockResolvedValue("");
    mockReadFile.mockResolvedValue(png(640, 480));
  });

  it("answers with how long it took and a screenshot", async () => {
    const result = await callTool("vm_wait_for_screen", { ...defaults, timeoutMs: 5000 });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/^The screen has been still for 250 ms, \d+ ms after the call\.$/);
    expect(result.content[1].type).toBe("image");
  });

  it("is an error when the time runs out, and still shows the screen", async () => {
    const result = await callTool("vm_wait_for_screen", { ...defaults, until: "changed" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("The screen did not change in 250 ms. This is the screen now.");
    expect(result.content[1].type).toBe("image");
  });

  it("says why it could not watch", async () => {
    mockWithDisplay.mockRejectedValue(new Error('VM "TestVM" is not running'));
    const result = await callTool("vm_wait_for_screen", defaults);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Could not watch the screen: VM "TestVM" is not running');
  });
});
