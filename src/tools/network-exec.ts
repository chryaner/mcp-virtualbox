import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Client as SSHClient } from "ssh2";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { vboxManage, parseMachineReadable, formatError } from "../vbox.js";
import { guestIPv4Addresses } from "../guest-properties.js";

export function registerNetworkExecTools(server: McpServer) {
  server.tool(
    "vm_exec_ssh",
    "Execute a command on a Linux guest via SSH",
    {
      host: z.string().default("127.0.0.1").describe("SSH host (use 127.0.0.1 with port forwarding)"),
      port: z.number().default(2222).describe("SSH port"),
      username: z.string().describe("SSH username"),
      password: z.string().optional().describe("SSH password"),
      privateKeyPath: z.string().optional().describe("Path on the host to an SSH private key file (a leading ~ is the home directory). Prefer this to privateKey: the key is read by the server and never enters the conversation."),
      privateKey: z.string().optional().describe("SSH private key contents. Use privateKeyPath instead when the key is in a file."),
      passphrase: z.string().optional().describe("Passphrase of the private key, if it has one"),
      command: z.string().describe("Command to execute"),
      timeoutMs: z.number().default(30000).describe("Timeout in ms"),
    },
    { title: "Run a command over SSH", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ host, port, username, password, privateKeyPath, privateKey: privateKeyText, passphrase, command, timeoutMs }) => {
      let privateKey = privateKeyText;
      if (privateKeyPath) {
        const path = privateKeyPath.replace(/^~(?=$|[/\\])/, homedir());
        try {
          privateKey = await readFile(path, "utf8");
        } catch (e) {
          return { content: [{ type: "text", text: `Cannot read the private key file "${path}": ${formatError(e)}` }], isError: true };
        }
      }
      return new Promise((resolve) => {
        const conn = new SSHClient();
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          conn.end();
          resolve({ content: [{ type: "text", text: `SSH timeout after ${timeoutMs}ms.\nstdout: ${stdout}\nstderr: ${stderr}` }], isError: true });
        }, timeoutMs);

        conn.on("ready", () => {
          conn.exec(command, (err, stream) => {
            if (err) {
              clearTimeout(timer);
              conn.end();
              resolve({ content: [{ type: "text", text: `SSH exec error: ${err.message}` }], isError: true });
              return;
            }
            stream.on("data", (data: Buffer) => { stdout += data.toString(); });
            stream.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
            stream.on("close", (code: number | null) => {
              clearTimeout(timer);
              conn.end();
              const output = [
                `Exit code: ${code}`,
                stdout ? `stdout:\n${stdout}` : "",
                stderr ? `stderr:\n${stderr}` : "",
              ].filter(Boolean).join("\n");
              resolve({ content: [{ type: "text", text: output }] });
            });
          });
        }).on("error", (err) => {
          clearTimeout(timer);
          resolve({ content: [{ type: "text", text: `SSH connection error: ${err.message}` }], isError: true });
        }).connect({
          host, port, username,
          ...(password ? { password } : {}),
          ...(privateKey ? { privateKey } : {}),
          ...(passphrase ? { passphrase } : {}),
          readyTimeout: timeoutMs,
          hostVerifier: () => true,
        });
      });
    },
  );

  server.tool(
    "vm_exec_winrm",
    "Execute a command on a Windows guest via WinRM (SOAP/HTTP, Basic auth)",
    {
      host: z.string().default("127.0.0.1").describe("WinRM host"),
      port: z.number().default(5985).describe("WinRM HTTP port"),
      username: z.string().describe("Windows username"),
      password: z.string().describe("Windows password"),
      command: z.string().describe("Command to execute (cmd.exe)"),
      usePowershell: z.boolean().default(false).describe("Execute as PowerShell command"),
      timeoutMs: z.number().default(30000).describe("Timeout in ms"),
    },
    { title: "Run a command over WinRM", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ host, port, username, password, command, usePowershell, timeoutMs }) => {
      const url = `http://${host}:${port}/wsman`;
      const auth = Buffer.from(`${username}:${password}`).toString("base64");

      const shellId = await winrmCreateShell(url, auth, timeoutMs);
      try {
        const actualCommand = usePowershell
          // Without this PowerShell writes its progress records to stderr as
          // CLIXML, in front of whatever the command itself has to say.
          ? `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from("$ProgressPreference = 'SilentlyContinue'; " + command, "utf16le").toString("base64")}`
          : command;

        const commandId = await winrmExecuteCommand(url, auth, shellId, actualCommand, timeoutMs);
        const result = await winrmReceiveOutput(url, auth, shellId, commandId, timeoutMs);
        return { content: [{ type: "text", text: result }] };
      } finally {
        await winrmDeleteShell(url, auth, shellId, timeoutMs).catch(() => {});
      }
    },
  );

  server.tool(
    "vm_get_guest_ip",
    "Get the guest IP address via VirtualBox guest properties",
    { vm: z.string().describe("VM name or UUID") },
    { title: "Get the guest's IP address", readOnlyHint: true, openWorldHint: false },
    async ({ vm }) => {
      try {
        const output = await vboxManage("guestproperty", "enumerate", vm, "--patterns", "/VirtualBox/GuestInfo/Net/*/V4/IP");
        const ips = guestIPv4Addresses(output);
        if (ips.length === 0) {
          return { content: [{ type: "text", text: "No guest IP found. Guest Additions may not be running or network not ready." }] };
        }
        return { content: [{ type: "text", text: JSON.stringify(ips) }] };
      } catch (e) {
        return { content: [{ type: "text", text: `Failed to get guest IP: ${formatError(e)}` }], isError: true };
      }
    },
  );

  server.tool(
    "vm_wait_for_guest_additions",
    "Wait until Guest Additions are running (polls GuestAdditionsRunLevel)",
    {
      vm: z.string().describe("VM name or UUID"),
      timeoutMs: z.number().default(120000).describe("Timeout in ms"),
      pollIntervalMs: z.number().default(3000).describe("Poll interval in ms"),
    },
    { title: "Wait for Guest Additions", readOnlyHint: true, openWorldHint: false },
    async ({ vm, timeoutMs, pollIntervalMs }) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        try {
          const output = await vboxManage("showvminfo", vm, "--machinereadable");
          const info = parseMachineReadable(output);
          const level = parseInt(info["GuestAdditionsRunLevel"] || "0", 10);
          if (level >= 2) {
            return { content: [{ type: "text", text: `Guest Additions running (level ${level}).` }] };
          }
        } catch { /* ignore */ }
        await new Promise(r => setTimeout(r, pollIntervalMs));
      }
      return { content: [{ type: "text", text: `Timeout waiting for Guest Additions after ${timeoutMs}ms.` }], isError: true };
    },
  );

  server.tool(
    "vm_wait_for_network",
    "Wait until the guest has a valid IP address",
    {
      vm: z.string().describe("VM name or UUID"),
      timeoutMs: z.number().default(120000).describe("Timeout in ms"),
      pollIntervalMs: z.number().default(3000).describe("Poll interval in ms"),
    },
    { title: "Wait for the guest's network", readOnlyHint: true, openWorldHint: false },
    async ({ vm, timeoutMs, pollIntervalMs }) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        try {
          const output = await vboxManage("guestproperty", "enumerate", vm, "--patterns", "/VirtualBox/GuestInfo/Net/*/V4/IP");
          const [ip] = guestIPv4Addresses(output);
          if (ip) {
            return { content: [{ type: "text", text: `Network ready. Guest IP: ${ip}` }] };
          }
        } catch { /* ignore */ }
        await new Promise(r => setTimeout(r, pollIntervalMs));
      }
      return { content: [{ type: "text", text: `Timeout waiting for network after ${timeoutMs}ms.` }], isError: true };
    },
  );

  server.tool(
    "vm_add_nat_port_forward",
    "Add a NAT port forwarding rule to the VM",
    {
      vm: z.string().describe("VM name or UUID"),
      name: z.string().describe("Rule name (e.g. 'ssh', 'winrm')"),
      protocol: z.enum(["tcp", "udp"]).default("tcp").describe("Protocol to forward: tcp (default) or udp"),
      hostPort: z.number().describe("Host port"),
      guestPort: z.number().describe("Guest port"),
      adapter: z.number().default(1).describe("Network adapter number (1-based)"),
    },
    { title: "Forward a host port to the guest", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ vm, name, protocol, hostPort, guestPort, adapter }) => {
      const rule = `${name},${protocol},,${hostPort},,${guestPort}`;
      // Check if VM is running - use controlvm for running VMs, modifyvm for powered-off ones
      const info = await vboxManage("showvminfo", vm, "--machinereadable");
      const state = parseMachineReadable(info)["VMState"];
      if (state === "running" || state === "paused") {
        await vboxManage("controlvm", vm, `natpf${adapter}`, rule);
      } else {
        await vboxManage("modifyvm", vm, `--natpf${adapter}`, rule);
      }
      return { content: [{ type: "text", text: `NAT port forward added: ${name} ${protocol} host:${hostPort} → guest:${guestPort}` }] };
    },
  );
}

// WinRM SOAP helpers
const WINRM_NS = "http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd";
const SHELL_NS = "http://schemas.microsoft.com/wbem/wsman/1/windows/shell";
const SOAP_NS = "http://www.w3.org/2003/05/soap-envelope";
const ADDR_NS = "http://schemas.xmlsoap.org/ws/2004/08/addressing";

// One WS-Management request. Windows answers a request without a MessageID
// and a ReplyTo with a fault (HTTP 500, "invalid SOAP headers"): every
// message needs an id of its own and somewhere to reply, and "anonymous"
// means on this same connection.
export function soapEnvelope(url: string, action: string, body: string, resourceUri?: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="${SOAP_NS}" xmlns:a="${ADDR_NS}" xmlns:w="${WINRM_NS}" xmlns:rsp="${SHELL_NS}">
  <s:Header>
    <a:To>${url}</a:To>
    <a:ReplyTo><a:Address s:mustUnderstand="true">${ADDR_NS}/role/anonymous</a:Address></a:ReplyTo>
    <a:MessageID>uuid:${randomUUID().toUpperCase()}</a:MessageID>
    <a:Action s:mustUnderstand="true">${action}</a:Action>
    ${resourceUri ? `<w:ResourceURI s:mustUnderstand="true">${resourceUri}</w:ResourceURI>` : ""}
    <w:MaxEnvelopeSize s:mustUnderstand="true">512000</w:MaxEnvelopeSize>
    <w:OperationTimeout>PT60S</w:OperationTimeout>
  </s:Header>
  <s:Body>${body}</s:Body>
</s:Envelope>`;
}

async function winrmPost(url: string, auth: string, body: string, timeout: number): Promise<string> {
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/soap+xml;charset=UTF-8",
      "Authorization": `Basic ${auth}`,
    },
    body,
    signal: AbortSignal.timeout(timeout),
  });
  if (!resp.ok) throw new Error(`WinRM HTTP ${resp.status}: ${await resp.text()}`);
  return resp.text();
}

async function winrmCreateShell(url: string, auth: string, timeout: number): Promise<string> {
  const body = `<rsp:Shell xmlns:rsp="${SHELL_NS}"><rsp:InputStreams>stdin</rsp:InputStreams><rsp:OutputStreams>stdout stderr</rsp:OutputStreams></rsp:Shell>`;
  const xml = soapEnvelope(url, "http://schemas.xmlsoap.org/ws/2004/09/transfer/Create", body, `${SHELL_NS}/cmd`);
  const resp = await winrmPost(url, auth, xml, timeout);
  const match = resp.match(/<rsp:ShellId>([^<]+)<\/rsp:ShellId>/);
  if (!match) throw new Error("Failed to create WinRM shell");
  return match[1];
}

async function winrmExecuteCommand(url: string, auth: string, shellId: string, command: string, timeout: number): Promise<string> {
  const body = `<rsp:CommandLine xmlns:rsp="${SHELL_NS}"><rsp:Command>${escapeXml(command)}</rsp:Command></rsp:CommandLine>`;
  const envelope = soapEnvelope(
    url,
    `${SHELL_NS}/Command`,
    body,
    `${SHELL_NS}/cmd`,
  ).replace("</s:Header>", `<w:SelectorSet><w:Selector Name="ShellId">${shellId}</w:Selector></w:SelectorSet></s:Header>`);
  const resp = await winrmPost(url, auth, envelope, timeout);
  const match = resp.match(/<rsp:CommandId>([^<]+)<\/rsp:CommandId>/);
  if (!match) throw new Error("Failed to execute WinRM command");
  return match[1];
}

async function winrmReceiveOutput(url: string, auth: string, shellId: string, commandId: string, timeout: number): Promise<string> {
  const body = `<rsp:Receive xmlns:rsp="${SHELL_NS}" SequenceId="0"><rsp:DesiredStream CommandId="${commandId}">stdout stderr</rsp:DesiredStream></rsp:Receive>`;

  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  let done = false;
  const maxIterations = 100;
  const deadline = Date.now() + timeout;

  for (let i = 0; i < maxIterations && !done; i++) {
    if (Date.now() > deadline) {
      throw new Error(`WinRM receive timed out after ${timeout}ms`);
    }
    // A new envelope for every poll: each request needs a MessageID of its
    // own, and Windows refuses one it has seen before.
    const envelope = soapEnvelope(
      url,
      `${SHELL_NS}/Receive`,
      body,
      `${SHELL_NS}/cmd`,
    ).replace("</s:Header>", `<w:SelectorSet><w:Selector Name="ShellId">${shellId}</w:Selector></w:SelectorSet></s:Header>`);
    const chunk = parseWinrmReceive(await winrmPost(url, auth, envelope, timeout));
    stdout += chunk.stdout;
    stderr += chunk.stderr;
    exitCode = chunk.exitCode ?? exitCode;
    done = chunk.done;
  }

  if (!done) {
    throw new Error(`WinRM receive exceeded max iterations (${maxIterations})`);
  }

  const parts = [];
  if (exitCode !== undefined) parts.push(`Exit code: ${exitCode}`);
  if (stdout) parts.push(`stdout:\n${stdout}`);
  if (stderr) parts.push(`stderr:\n${stderr}`);
  return parts.join("\n") || "(no output)";
}

// What one Receive answer holds: the output so far, and whether the command
// has finished. Asking again after it has finished is an error ("The
// operation was canceled by the user"), so "done" has to be read right: the
// state is an attribute that comes after the command id,
//   <rsp:CommandState CommandId="..." State=".../CommandState/Done">
export function parseWinrmReceive(resp: string): { stdout: string; stderr: string; done: boolean; exitCode?: number } {
  let stdout = "";
  let stderr = "";
  for (const match of resp.matchAll(/<rsp:Stream\s+Name="(stdout|stderr)"[^>]*>([^<]*)<\/rsp:Stream>/g)) {
    const decoded = Buffer.from(match[2], "base64").toString("utf-8");
    if (match[1] === "stdout") stdout += decoded;
    else stderr += decoded;
  }
  const done = /<rsp:CommandState\b[^>]*\bState="[^"]*\/Done"/.test(resp);
  const exit = resp.match(/<rsp:ExitCode>(-?\d+)<\/rsp:ExitCode>/);
  return { stdout, stderr, done, exitCode: exit ? Number(exit[1]) : undefined };
}

async function winrmDeleteShell(url: string, auth: string, shellId: string, timeout: number): Promise<void> {
  const envelope = soapEnvelope(
    url,
    "http://schemas.xmlsoap.org/ws/2004/09/transfer/Delete",
    "",
    `${SHELL_NS}/cmd`,
  ).replace("</s:Header>", `<w:SelectorSet><w:Selector Name="ShellId">${shellId}</w:Selector></w:SelectorSet></s:Header>`);
  await winrmPost(url, auth, envelope, timeout);
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
