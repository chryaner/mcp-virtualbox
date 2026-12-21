import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { execFile } from "node:child_process";
import { vboxManage, formatError } from "../vbox.js";
import { resolveScancodes, getAvailableKeys } from "../scancodes.js";
import { config } from "../types.js";
import { MOUSE_BUTTONS, MOUSE_EVENT_GAP_MS, putMouseEvents, putMouseWheel, type MouseButton, type MouseEvent } from "../webservice.js";
import { maxWidthSchema, screenshotContent } from "./display.js";

// Every input tool can hand back what the screen shows afterwards, which
// saves the caller a vm_screenshot call per step of a vision loop.
const screenshotAfterMs = z.number().int().min(0).max(30000).optional()
  .describe("Return a screenshot taken this many ms after the input, so a separate vm_screenshot call is not needed. Give the guest time to react: 300-1000 for a click or a key, more for a screen that loads. Omit for no screenshot.");
const keyboardMaxWidth = maxWidthSchema
  .describe("Scale that screenshot down to at most this many pixels wide, as in vm_screenshot.");
const mouseMaxWidth = maxWidthSchema
  .describe("The maxWidth of the vm_screenshot the coordinates were read from. The coordinates are then pixels of that scaled image, and a screenshot returned by this call is scaled the same way. Omit when the coordinates come from a full-size screenshot.");

type Result = { content: Awaited<ReturnType<typeof screenshotContent>>; isError?: boolean };

// The answer to an input that went through: what was done and, if asked for,
// the screen a moment later. A screenshot that fails does not make the input
// an error: it happened.
async function done(vm: string, text: string, afterMs?: number, maxWidth?: number): Promise<Result> {
  if (afterMs === undefined) return { content: [{ type: "text", text }] };
  if (afterMs > 0) await new Promise((r) => setTimeout(r, afterMs));
  try {
    return { content: [{ type: "text", text }, ...(await screenshotContent(vm, maxWidth))] };
  } catch (e) {
    return { content: [{ type: "text", text: `${text}\nThe screenshot afterwards failed: ${formatError(e)}` }] };
  }
}

export function registerInputTools(server: McpServer) {
  server.tool(
    "vm_keyboard_scancode",
    "Send named key combinations as PS/2 scancodes (e.g. 'enter', 'ctrl+alt+delete', 'f8', 'tab'). Use this for special keys, shortcuts, and navigation. Numeric-keypad keys are available as kp_0..kp_9, kp_enter, kp_dot, kp_plus, kp_minus, kp_star, kp_slash. For keys not in the named map, pass raw make/break bytes via 'raw'.",
    {
      vm: z.string().describe("VM name or UUID"),
      keys: z.string().optional().describe("Key combo like 'enter', 'tab', 'f8', 'ctrl+alt+delete', 'alt+f4', 'shift+a', 'kp_1'. Either 'keys' or 'raw' must be provided."),
      raw: z.string().optional().describe("Raw PS/2 Set 1 scancode bytes as space-separated hex, sent verbatim (e.g. '4f cf' for keypad-1 make+break). Include both make and break bytes. Use when a key is not in the named map. Takes precedence over 'keys'."),
      count: z.number().default(1).describe("Number of times to send the key combo"),
      delayMs: z.number().default(50).describe("Delay in ms between repeated key presses"),
      screenshotAfterMs,
      maxWidth: keyboardMaxWidth,
    },
    { title: "Press keys", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, keys, raw, count, delayMs, screenshotAfterMs, maxWidth }) => {
      let codes: string[];
      if (raw !== undefined) {
        codes = raw.trim().split(/\s+/).filter(Boolean).map(b => b.toLowerCase());
        const bad = codes.find(b => !/^[0-9a-f]{1,2}$/.test(b));
        if (codes.length === 0 || bad) {
          return {
            content: [{ type: "text", text: `Error: 'raw' must be space-separated hex bytes (e.g. '4f cf').${bad ? ` Invalid byte: "${bad}"` : ""}` }],
            isError: true,
          };
        }
        codes = codes.map(b => b.padStart(2, "0"));
      } else if (keys !== undefined) {
        try {
          codes = resolveScancodes(keys);
        } catch (e) {
          return {
            content: [{ type: "text", text: `Error: ${formatError(e)}\n\nAvailable keys: ${getAvailableKeys().join(", ")}` }],
            isError: true,
          };
        }
      } else {
        return {
          content: [{ type: "text", text: "Error: provide either 'keys' (named combo) or 'raw' (hex scancode bytes)." }],
          isError: true,
        };
      }

      for (let i = 0; i < count; i++) {
        await vboxManage("controlvm", vm, "keyboardputscancode", ...codes);
        if (i < count - 1 && delayMs > 0) {
          await new Promise(r => setTimeout(r, delayMs));
        }
      }
      const label = raw !== undefined ? `raw [${codes.join(" ")}]` : `"${keys}"`;
      return done(vm, `Sent ${label} x${count} (scancodes: ${codes.join(" ")})`, screenshotAfterMs, maxWidth);
    },
  );

  server.tool(
    "vm_keyboard_type",
    "Type printable text string into the VM (uses keyboardputstring). For special keys use vm_keyboard_scancode instead. Long strings are chunked with an inter-chunk delay to avoid overrunning the guest keyboard buffer (which silently drops characters).",
    {
      vm: z.string().describe("VM name or UUID"),
      text: z.string().describe("Text to type"),
      chunkSize: z.number().default(50).describe("Max characters sent per keyboardputstring call. Smaller is safer; the guest keyboard buffer overruns and drops characters if fed too much at once."),
      delayMs: z.number().default(30).describe("Delay in ms between chunks, giving the guest time to drain its keyboard buffer."),
      screenshotAfterMs,
      maxWidth: keyboardMaxWidth,
    },
    { title: "Type text", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, text, chunkSize, delayMs, screenshotAfterMs, maxWidth }) => {
      const size = Math.max(1, chunkSize);
      for (let i = 0; i < text.length; i += size) {
        const chunk = text.slice(i, i + size);
        await vboxManage("controlvm", vm, "keyboardputstring", chunk);
        if (i + size < text.length && delayMs > 0) {
          await new Promise(r => setTimeout(r, delayMs));
        }
      }
      return done(vm, `Typed ${text.length} characters.`, screenshotAfterMs, maxWidth);
    },
  );

  server.tool(
    "vm_mouse_click",
    "Click at absolute screen coordinates. Coordinates are screenshot pixels: (0, 0) is the top-left corner of what vm_screenshot returns. The VM needs a USB tablet as its pointing device, which vm_create sets up.",
    {
      vm: z.string().describe("VM name or UUID"),
      x: z.number().describe("X coordinate (pixels from left)"),
      y: z.number().describe("Y coordinate (pixels from top)"),
      button: z.enum(["left", "right", "middle"]).default("left").describe("Mouse button"),
      doubleClick: z.boolean().default(false).describe("Double click"),
      maxWidth: mouseMaxWidth,
      screenshotAfterMs,
    },
    { title: "Click the mouse", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, x, y, button, doubleClick, maxWidth, screenshotAfterMs }) => {
      const clicked = `Clicked ${button} at (${x}, ${y})${doubleClick ? " (double)" : ""}`;
      try {
        await putMouseEvents(vm, clickEvents(x, y, button, doubleClick), maxWidth);
      } catch (e) {
        // The web service ships with VirtualBox, so this is the rare
        // installation without it, or one where it will not start. The Python
        // helper this tool used before 1.1 is still tried, for a click only,
        // and only at full size: it cannot ask how large the screen is.
        if (maxWidth) return { content: [{ type: "text", text: `Mouse click failed: ${formatError(e)}` }], isError: true };
        const viaPython = await clickWithPython(vm, x, y, button, doubleClick);
        if (viaPython !== undefined) {
          return {
            content: [{ type: "text", text: `Mouse click failed: ${formatError(e)}\nThe Python fallback failed too: ${viaPython}` }],
            isError: true,
          };
        }
      }
      return done(vm, clicked, screenshotAfterMs, maxWidth);
    },
  );

  server.tool(
    "vm_mouse_move",
    "Move the mouse pointer to absolute screen coordinates without pressing a button: to hover over something, or to aim vm_mouse_scroll. Coordinates are screenshot pixels.",
    {
      vm: z.string().describe("VM name or UUID"),
      x: z.number().describe("X coordinate (pixels from left)"),
      y: z.number().describe("Y coordinate (pixels from top)"),
      maxWidth: mouseMaxWidth,
      screenshotAfterMs,
    },
    { title: "Move the mouse pointer", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ vm, x, y, maxWidth, screenshotAfterMs }) => {
      try {
        await putMouseEvents(vm, [{ x, y, buttons: 0 }], maxWidth);
      } catch (e) {
        return { content: [{ type: "text", text: `Mouse move failed: ${formatError(e)}` }], isError: true };
      }
      return done(vm, `Moved to (${x}, ${y})`, screenshotAfterMs, maxWidth);
    },
  );

  server.tool(
    "vm_mouse_scroll",
    "Turn the mouse wheel. It scrolls whatever is under the pointer, so pass x and y to aim it first, or omit them to scroll where the pointer already is.",
    {
      vm: z.string().describe("VM name or UUID"),
      clicks: z.number().int().describe("Wheel notches: positive scrolls down, negative scrolls up"),
      x: z.number().optional().describe("X coordinate to move the pointer to first (pixels from left). Give both x and y, or neither."),
      y: z.number().optional().describe("Y coordinate to move the pointer to first (pixels from top). Give both x and y, or neither."),
      maxWidth: mouseMaxWidth,
      screenshotAfterMs,
    },
    { title: "Turn the mouse wheel", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ vm, clicks, x, y, maxWidth, screenshotAfterMs }) => {
      if ((x === undefined) !== (y === undefined)) {
        return { content: [{ type: "text", text: "Error: give both x and y to aim the scroll, or neither." }], isError: true };
      }
      try {
        if (x !== undefined && y !== undefined) await putMouseEvents(vm, [{ x, y, buttons: 0 }], maxWidth);
        await putMouseWheel(vm, clicks);
      } catch (e) {
        return { content: [{ type: "text", text: `Mouse scroll failed: ${formatError(e)}` }], isError: true };
      }
      const where = x !== undefined ? ` at (${x}, ${y})` : "";
      return done(vm, `Scrolled ${clicks > 0 ? "down" : "up"} ${Math.abs(clicks)}${where}`, screenshotAfterMs, maxWidth);
    },
  );

  server.tool(
    "vm_mouse_drag",
    "Press a mouse button at one point, move to another and release: drag a window, a slider or a file, or select a region. Coordinates are screenshot pixels.",
    {
      vm: z.string().describe("VM name or UUID"),
      fromX: z.number().describe("X coordinate to press at (pixels from left)"),
      fromY: z.number().describe("Y coordinate to press at (pixels from top)"),
      toX: z.number().describe("X coordinate to release at (pixels from left)"),
      toY: z.number().describe("Y coordinate to release at (pixels from top)"),
      button: z.enum(["left", "right", "middle"]).default("left").describe("Mouse button to hold"),
      steps: z.number().int().min(1).max(100).default(10).describe(`Intermediate positions the pointer passes through, ${MOUSE_EVENT_GAP_MS} ms apart. Programs that track a drag ignore a pointer that jumps straight to the end.`),
      maxWidth: mouseMaxWidth,
      screenshotAfterMs,
    },
    { title: "Drag with the mouse", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ vm, fromX, fromY, toX, toY, button, steps, maxWidth, screenshotAfterMs }) => {
      try {
        await putMouseEvents(vm, dragEvents(fromX, fromY, toX, toY, button, steps), maxWidth);
      } catch (e) {
        return { content: [{ type: "text", text: `Mouse drag failed: ${formatError(e)}` }], isError: true };
      }
      return done(vm, `Dragged ${button} from (${fromX}, ${fromY}) to (${toX}, ${toY})`, screenshotAfterMs, maxWidth);
    },
  );
}

// A click is the pointer arriving, the button going down and coming up
// again; a double click is that twice.
export function clickEvents(x: number, y: number, button: MouseButton, double: boolean): MouseEvent[] {
  const down = MOUSE_BUTTONS[button];
  const once: MouseEvent[] = [{ x, y, buttons: down }, { x, y, buttons: 0 }];
  return [{ x, y, buttons: 0 }, ...once, ...(double ? once : [])];
}

// A drag is the pointer arriving, the button going down, the pointer
// travelling in a straight line with the button held, and the button coming
// up at the far end.
export function dragEvents(fromX: number, fromY: number, toX: number, toY: number, button: MouseButton, steps: number): MouseEvent[] {
  const down = MOUSE_BUTTONS[button];
  const events: MouseEvent[] = [{ x: fromX, y: fromY, buttons: 0 }, { x: fromX, y: fromY, buttons: down }];
  for (let i = 1; i <= steps; i++) {
    events.push({
      x: Math.round(fromX + ((toX - fromX) * i) / steps),
      y: Math.round(fromY + ((toY - fromY) * i) / steps),
      buttons: down,
    });
  }
  events.push({ x: toX, y: toY, buttons: 0 });
  return events;
}

// Resolves to undefined when the click went through, or to why it did not.
function clickWithPython(vm: string, x: number, y: number, button: string, double: boolean): Promise<string | undefined> {
  return new Promise((resolve) => {
    const args = [config.mouseHelperPath, vm, String(x), String(y), button];
    if (double) args.push("--double");
    execFile(config.pythonPath, args, { timeout: config.defaultTimeout }, (err, _stdout, stderr) => {
      resolve(err ? (stderr.trim() || err.message) : undefined);
    });
  });
}
