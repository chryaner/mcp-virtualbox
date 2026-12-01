import { describe, it, expect, vi, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

vi.mock("../vbox.js", () => ({
  vboxManage: vi.fn(),
  formatError: vi.fn((e: unknown) => e instanceof Error ? e.message : String(e)),
}));

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

vi.mock("../webservice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../webservice.js")>()),
  putMouseEvents: vi.fn(),
  putMouseWheel: vi.fn(),
}));

vi.mock("./display.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./display.js")>()),
  screenshotContent: vi.fn(),
}));

import { execFile } from "node:child_process";
import { vboxManage } from "../vbox.js";
import { putMouseEvents, putMouseWheel } from "../webservice.js";
import { screenshotContent } from "./display.js";
import { registerInputTools } from "./input.js";

const mockVboxManage = vi.mocked(vboxManage);
const mockPutMouseEvents = vi.mocked(putMouseEvents);
const mockPutMouseWheel = vi.mocked(putMouseWheel);
const mockScreenshotContent = vi.mocked(screenshotContent);
const mockExecFile = vi.mocked(execFile);

let toolHandlers: Map<string, Function>;

beforeEach(() => {
  vi.clearAllMocks();
  const server = new McpServer({ name: "test", version: "1.0.0" }, { capabilities: { tools: {} } });
  toolHandlers = new Map();
  // @ts-ignore
  server.tool = (...args: unknown[]) => {
    toolHandlers.set(args[0] as string, args[args.length - 1] as Function);
  };
  registerInputTools(server);
});

function callTool(name: string, params: Record<string, unknown> = {}) {
  const handler = toolHandlers.get(name);
  if (!handler) throw new Error(`Tool ${name} not registered`);
  return handler(params);
}

describe("vm_keyboard_scancode", () => {
  it("sends scancodes for a named key", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_keyboard_scancode", {
      vm: "TestVM", keys: "enter", count: 1, delayMs: 50,
    });
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "keyboardputscancode", "1c", "9c");
    expect(result.content[0].text).toContain("enter");
  });

  it("sends key combo multiple times", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_keyboard_scancode", {
      vm: "TestVM", keys: "tab", count: 3, delayMs: 0,
    });
    expect(mockVboxManage).toHaveBeenCalledTimes(3);
  });

  it("returns error for unknown key", async () => {
    const result = await callTool("vm_keyboard_scancode", {
      vm: "TestVM", keys: "nonexistent", count: 1, delayMs: 50,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Available keys");
  });

  it("sends named keypad keys", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_keyboard_scancode", {
      vm: "TestVM", keys: "kp_1", count: 1, delayMs: 50,
    });
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "keyboardputscancode", "4f", "cf");
  });

  it("sends raw scancode bytes verbatim", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_keyboard_scancode", {
      vm: "TestVM", raw: "4f cf", count: 1, delayMs: 50,
    });
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "keyboardputscancode", "4f", "cf");
    expect(result.content[0].text).toContain("raw");
  });

  it("normalizes and pads raw hex bytes", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_keyboard_scancode", {
      vm: "TestVM", raw: "E0  1C", count: 1, delayMs: 50,
    });
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "keyboardputscancode", "e0", "1c");
  });

  it("raw takes precedence over keys", async () => {
    mockVboxManage.mockResolvedValue("");
    await callTool("vm_keyboard_scancode", {
      vm: "TestVM", keys: "enter", raw: "4f cf", count: 1, delayMs: 50,
    });
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "keyboardputscancode", "4f", "cf");
  });

  it("returns error for invalid raw bytes", async () => {
    const result = await callTool("vm_keyboard_scancode", {
      vm: "TestVM", raw: "4f zz", count: 1, delayMs: 50,
    });
    expect(result.isError).toBe(true);
    expect(mockVboxManage).not.toHaveBeenCalled();
  });

  it("returns error when neither keys nor raw provided", async () => {
    const result = await callTool("vm_keyboard_scancode", {
      vm: "TestVM", count: 1, delayMs: 50,
    });
    expect(result.isError).toBe(true);
    expect(mockVboxManage).not.toHaveBeenCalled();
  });
});

describe("vm_keyboard_type", () => {
  it("types text in chunks of the given size", async () => {
    mockVboxManage.mockResolvedValue("");
    const longText = "a".repeat(150);
    await callTool("vm_keyboard_type", { vm: "TestVM", text: longText, chunkSize: 50, delayMs: 0 });
    // 150 chars / 50 chunk size = 3 calls
    expect(mockVboxManage).toHaveBeenCalledTimes(3);
    expect(mockVboxManage).toHaveBeenCalledWith("controlvm", "TestVM", "keyboardputstring", "a".repeat(50));
  });

  it("sends the full string without dropping characters", async () => {
    mockVboxManage.mockResolvedValue("");
    // Distinct chars so a dropped/duplicated chunk is detectable on reassembly.
    const text = Array.from({ length: 333 }, (_, i) => String.fromCharCode(33 + (i % 90))).join("");
    await callTool("vm_keyboard_type", { vm: "TestVM", text, chunkSize: 50, delayMs: 0 });
    const sent = mockVboxManage.mock.calls.map(c => c[3]).join("");
    expect(sent).toBe(text);
  });

  it("delays between chunks but not after the last", async () => {
    vi.useFakeTimers();
    try {
      mockVboxManage.mockResolvedValue("");
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      const promise = callTool("vm_keyboard_type", { vm: "TestVM", text: "a".repeat(150), chunkSize: 50, delayMs: 30 });
      await vi.runAllTimersAsync();
      await promise;
      // 3 chunks → 2 inter-chunk delays
      expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns character count", async () => {
    mockVboxManage.mockResolvedValue("");
    const result = await callTool("vm_keyboard_type", { vm: "TestVM", text: "hello", chunkSize: 50, delayMs: 0 });
    expect(result.content[0].text).toContain("5 characters");
  });
});

describe("screenshotAfterMs", () => {
  const picture = [
    { type: "image" as const, data: "cGljdHVyZQ==", mimeType: "image/png" },
    { type: "text" as const, text: "Screenshot: 640x480 pixels." },
  ];

  beforeEach(() => {
    mockVboxManage.mockResolvedValue("");
    mockPutMouseEvents.mockResolvedValue(undefined);
    mockPutMouseWheel.mockResolvedValue(undefined);
    mockScreenshotContent.mockResolvedValue(picture);
  });

  it("is not taken unless asked for", async () => {
    const result = await callTool("vm_mouse_click", { vm: "TestVM", x: 5, y: 6, button: "left", doubleClick: false });
    expect(result.content).toEqual([{ type: "text", text: "Clicked left at (5, 6)" }]);
    expect(mockScreenshotContent).not.toHaveBeenCalled();
  });

  it.each([
    ["vm_keyboard_scancode", { keys: "enter", count: 1, delayMs: 0 }],
    ["vm_keyboard_type", { text: "hello", chunkSize: 50, delayMs: 0 }],
    ["vm_mouse_click", { x: 5, y: 6, button: "left", doubleClick: false }],
    ["vm_mouse_move", { x: 5, y: 6 }],
    ["vm_mouse_scroll", { clicks: 2 }],
    ["vm_mouse_drag", { fromX: 1, fromY: 2, toX: 3, toY: 4, button: "left", steps: 2 }],
  ])("%s answers with what it did and then the screen", async (name, params) => {
    const result = await callTool(name, { vm: "TestVM", ...params, screenshotAfterMs: 0, maxWidth: 640 });
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(3);
    expect(result.content[0].type).toBe("text");
    expect(result.content.slice(1)).toEqual(picture);
    expect(mockScreenshotContent).toHaveBeenCalledWith("TestVM", 640);
  });

  it("waits that long before it looks", async () => {
    vi.useFakeTimers();
    try {
      const promise = callTool("vm_keyboard_scancode", { vm: "TestVM", keys: "enter", count: 1, delayMs: 0, screenshotAfterMs: 800 });
      await vi.advanceTimersByTimeAsync(799);
      expect(mockScreenshotContent).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await promise;
      expect(mockScreenshotContent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not turn an input that went through into an error when the screenshot fails", async () => {
    mockScreenshotContent.mockRejectedValue(new Error("Machine is not running"));
    const result = await callTool("vm_keyboard_scancode", { vm: "TestVM", keys: "enter", count: 1, delayMs: 0, screenshotAfterMs: 0 });
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: 'Sent "enter" x1 (scancodes: 1c 9c)\nThe screenshot afterwards failed: Machine is not running' },
    ]);
  });

  it("is not taken after an input that failed", async () => {
    mockPutMouseEvents.mockRejectedValue(new Error("no absolute pointing device"));
    const result = await callTool("vm_mouse_move", { vm: "TestVM", x: 5, y: 6, screenshotAfterMs: 0 });
    expect(result.isError).toBe(true);
    expect(mockScreenshotContent).not.toHaveBeenCalled();
  });
});

describe("maxWidth on the mouse tools", () => {
  beforeEach(() => {
    mockPutMouseEvents.mockResolvedValue(undefined);
    mockPutMouseWheel.mockResolvedValue(undefined);
  });

  it.each([
    ["vm_mouse_click", { x: 5, y: 6, button: "left", doubleClick: false }],
    ["vm_mouse_move", { x: 5, y: 6 }],
    ["vm_mouse_scroll", { clicks: 2, x: 5, y: 6 }],
    ["vm_mouse_drag", { fromX: 1, fromY: 2, toX: 3, toY: 4, button: "left", steps: 2 }],
  ])("%s sends its coordinates as pixels of an image that wide", async (name, params) => {
    await callTool(name, { vm: "TestVM", ...params, maxWidth: 800 });
    expect(mockPutMouseEvents.mock.calls[0][3]).toBe(800);
  });

  it("sends coordinates of a full-size screenshot as they are", async () => {
    await callTool("vm_mouse_click", { vm: "TestVM", x: 5, y: 6, button: "left", doubleClick: false });
    expect(mockPutMouseEvents.mock.calls[0][3]).toBeUndefined();
  });

  it("does not fall back to the Python helper, which cannot scale", async () => {
    mockPutMouseEvents.mockRejectedValue(new Error("could not start the VirtualBox web service"));
    const result = await callTool("vm_mouse_click", { vm: "TestVM", x: 5, y: 6, button: "left", doubleClick: false, maxWidth: 800 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Mouse click failed: could not start the VirtualBox web service");
    expect(mockExecFile).not.toHaveBeenCalled();
  });
});
