#!/usr/bin/env node
/**
 * dsh-federated-harness — federated MCP bridge: a standalone stdio MCP server.
 *
 * Exposes the handoff surface to third-party harnesses (Codex, Claude Code,
 * ZCode): bounded reads of the exported shared transcript (`dsh_context_read`),
 * the cross-harness notes file (`dsh_notes_read` / `dsh_notes_write`), and the
 * shareable DSH tools such as `dsh_open_file` that call back into the DSH web
 * host. The host injects this process into each harness's MCP configuration
 * with the session's handoff directory on the command line.
 *
 * Protocol: minimal newline-delimited JSON-RPC 2.0 (MCP stdio), zero runtime
 * dependencies, mirroring the dsh-remote-ssh MCP server.
 *
 * Launch: node federated-mcp.js --handoff <dir> --session <id> --tools a,b,c
 * Environment: DSH_FEDERATED_HTTP (web origin for shared tools, optional).
 */

import fs from "node:fs";
import path from "node:path";

const PROTOCOL_VERSIONS = ["2025-06-18", "2024-11-05"];
const PAGE_BYTES = 16 * 1024;
const NOTES_CAP_BYTES = 64 * 1024;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (typeof key !== "string" || !key.startsWith("--")) continue;
    out[key.slice(2)] = argv[i + 1];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const sessionsRoot = args["sessions-root"]; // 静态配置模式：从活跃会话记录动态解析
/** 解析当前活跃会话（静态模式每次调用时读取，跟随 DSH 切换的会话）。 */
function activeSession() {
  if (sessionsRoot === undefined) return { handoffDir: args.handoff, sessionId: args.session };
  try {
    const record = JSON.parse(fs.readFileSync(path.join(sessionsRoot, "active-session.json"), "utf8"));
    return { handoffDir: record.handoffDir, sessionId: record.sessionId };
  } catch {
    return { handoffDir: undefined, sessionId: undefined };
  }
}
const enabledTools = sessionsRoot === undefined
  ? String(args.tools ?? "").split(",").map((t) => t.trim()).filter((t) => t !== "")
  : ["dsh_context_read", "dsh_notes_read", "dsh_notes_write", "dsh_open_file"];
const httpOrigin = process.env.DSH_FEDERATED_HTTP;

const initial = activeSession();
if (initial.handoffDir === undefined || initial.sessionId === undefined) {
  process.stderr.write("usage: node federated-mcp.js --handoff <dir> --session <id> [--tools a,b] | --sessions-root <dir>\n");
  process.exit(2);
}

/** 活跃会话的 handoff 目录（静态模式下随 active-session.json 变化）。 */
function handoffDir() {
  return sessionsRoot === undefined ? args.handoff : activeSession().handoffDir;
}
function sessionId() {
  return sessionsRoot === undefined ? args.session : activeSession().sessionId;
}
const transcriptPath = () => path.join(handoffDir() ?? ".", "transcript.md");
const envelopePath = () => path.join(handoffDir() ?? ".", "dsh.handoff.v2.json");
const notesPath = () => path.join(handoffDir() ?? ".", "notes.md");

function toolEntry(id, description, inputSchema) {
  return enabledTools.includes(id) ? [{ id, description, inputSchema }] : [];
}

// 共享 DSH 工具清单：宿主每个外部回合重写，tools/list 实时读取。
function sharedManifest() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(handoffDir() ?? ".", "shared-tools.json"), "utf8"));
    return Array.isArray(parsed.tools) ? parsed.tools : [];
  } catch {
    return [];
  }
}

let dshRequestSeq = 0;

/** 通过请求/响应文件把一次调用交给 DSH 宿主执行（规避 HTTP 围栏），轮询等待结果。 */
async function callDshTool(tool, toolArguments) {
  fs.mkdirSync(path.join(handoffDir() ?? ".", "dsh-tool-requests"), { recursive: true, mode: 0o700 });
  const id = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const requestPath = path.join(handoffDir() ?? ".", "dsh-tool-requests", `${id}.request.json`);
  const responsePath = path.join(handoffDir() ?? ".", "dsh-tool-requests", `${id}.response.json`);
  fs.writeFileSync(requestPath, JSON.stringify({ id, tool, arguments: toolArguments ?? {} }, null, 2), "utf8");
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      const response = JSON.parse(fs.readFileSync(responsePath, "utf8"));
      try { fs.rmSync(responsePath, { force: true }); } catch {}
      const text = response.ok === true ? response.text : `DSH tool failed: ${response.error ?? "unknown error"}`;
      return { text, isError: response.ok !== true };
    } catch {}
  }
  try { fs.rmSync(requestPath, { force: true }); } catch {}
  return { text: "DSH tool call timed out after 120s", isError: true };
}

const TOOLS = [
  ...toolEntry(
    "dsh_context_read",
    "Read the shared conversation context exported by DSH. Returns envelope facts and one page of the exported transcript. Use offset (bytes) and limit (bytes, max 16384) to page forward; start at 0.",
    {
      type: "object",
      properties: {
        offset: { type: "number", description: "Byte offset to read from (default 0)." },
        limit: { type: "number", description: `Maximum bytes to return (default ${String(PAGE_BYTES)}).` },
      },
      required: [],
    },
  ),
  ...toolEntry(
    "dsh_notes_read",
    "Read the shared cross-harness notes for this conversation (goal, decisions, progress, next steps).",
    { type: "object", properties: {}, required: [] },
  ),
  ...toolEntry(
    "dsh_notes_write",
    "Replace the shared cross-harness notes with your full updated version (goal, key decisions, progress so far, open problems, next steps). Keep it compact: the file is capped at 64 KiB, so rewrite compactly rather than appending forever.",
    {
      type: "object",
      properties: {
        content: { type: "string", description: "Full replacement content of the notes file." },
      },
      required: ["content"],
    },
  ),
  ...toolEntry(
    "dsh_open_file",
    "Open a file in the DSH workspace viewer (sidebar) so the user sees it. Paths resolve against the session workspace; absolute paths are passed through.",
    {
      type: "object",
      properties: {
        path: { type: "string", description: "File path to open in DSH." },
      },
      required: ["path"],
    },
  ),
];

function envelopeFacts() {
  try {
    const parsed = JSON.parse(fs.readFileSync(envelopePath(), "utf8"));
    return {
      schema: parsed.schema,
      route: parsed.route,
      handoff: parsed.handoff,
      briefSource: parsed.briefSource,
      notes: parsed.notes === undefined ? "none" : { updatedAt: parsed.notes.updatedAt, stale: parsed.notes.stale },
      transcript: parsed.transcript,
    };
  } catch {
    return { note: "no envelope has been written for this session yet" };
  }
}

const toolHandlers = {
  async dsh_context_read(_info, input) {
    const offset = Number(input.offset) > 0 ? Math.floor(Number(input.offset)) : 0;
    const limit = Math.min(Math.max(Number(input.limit) > 0 ? Math.floor(Number(input.limit)) : PAGE_BYTES, 1), PAGE_BYTES);
    let body = "";
    try {
      const fd = fs.openSync(transcriptPath(), "r");
      try {
        const total = fs.fstatSync(fd).size;
        const length = Math.max(0, Math.min(limit, total - offset));
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, offset);
        body = buffer.toString("utf8");
        const facts = envelopeFacts();
        const done = offset + length >= total;
        const lines = [JSON.stringify({ envelope: facts, page: { offset, length, total, done } })];
        if (body !== "") lines.push("", body);
        if (!done) {
          lines.push("", `[page ended at byte ${String(offset + length)} of ${String(total)} — continue with offset ${String(offset + length)}]`);
        } else if (offset >= total) {
          lines.push("", "(the offset is past the end of the export — start over at 0)");
        }
        return { text: lines.join("\n") };
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      return { text: `the transcript export is not readable: ${String(error?.message ?? error)}`, isError: true };
    }
  },
  async dsh_notes_read() {
    try {
      const content = fs.readFileSync(notesPath(), "utf8");
      return { text: content === "" ? "(the notes are empty)" : content };
    } catch {
      return { text: "(no notes exist yet — write the first version with dsh_notes_write)" };
    }
  },
  async dsh_notes_write(_info, input) {
    const content = String(input.content ?? "");
    if (content.trim() === "") return { text: "refusing to write empty notes; pass the full updated content", isError: true };
    if (Buffer.byteLength(content, "utf8") > NOTES_CAP_BYTES) {
      return {
        text: `the notes file is capped at ${String(NOTES_CAP_BYTES)} bytes; your write was ${String(Buffer.byteLength(content, "utf8"))} bytes. Rewrite the file compactly (drop stale detail, keep goal/decisions/next steps) and write the full replacement again.`,
        isError: true,
      };
    }
    fs.mkdirSync(handoffDir() ?? ".", { recursive: true, mode: 0o700 });
    const temporary = path.join(handoffDir() ?? ".", ".notes.tmp");
    fs.writeFileSync(temporary, content.endsWith("\n") ? content : `${content}\n`, "utf8");
    fs.renameSync(temporary, notesPath());
    return { text: `notes updated (${String(Buffer.byteLength(content, "utf8"))} bytes of ${String(NOTES_CAP_BYTES)} cap)` };
  },
  async dsh_open_file(_info, input) {
    if (httpOrigin === undefined) {
      return { text: "the DSH web origin is not configured for this session, so DSH-side tools are unavailable", isError: true };
    }
    const target = String(input.path ?? "");
    if (target === "") return { text: "path is required", isError: true };
    try {
      const response = await fetch(`${httpOrigin}/federated-harness/api/shared-tools/open-file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, path: target }),
      });
      const body = await response.text();
      if (!response.ok) return { text: `DSH refused to open the file: ${body.slice(0, 300)}`, isError: true };
      return { text: body === "" ? "opened in DSH" : body.slice(0, 300) };
    } catch (error) {
      return { text: `could not reach DSH: ${String(error?.message ?? error)}`, isError: true };
    }
  },
};

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function handleRequest(message) {
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      return jsonRpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "dsh-federated-harness", version: "1.0.0" },
      });
    case "ping":
      return jsonRpcResult(id, {});
    case "tools/list":
      return jsonRpcResult(id, {
        tools: [
          ...TOOLS.map((tool) => ({
            name: tool.id,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
          ...sharedManifest().map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        ],
      });
    case "tools/call": {
      const name = params?.name;
      if (String(name).startsWith("dsh_tool_") || name === "dsh_open_file") {
        const tool = name === "dsh_open_file" ? "dsh_open_file" : String(name).slice("dsh_tool_".length);
        const outcome = await callDshTool(tool, params?.arguments ?? {});
        return jsonRpcResult(id, { content: [{ type: "text", text: outcome.text }], isError: outcome.isError === true });
      }
      const handler = toolHandlers[name];
      if (handler === undefined) return jsonRpcError(id, -32602, `unknown tool: ${String(name)}`);
      try {
        const { text, isError } = await handler({}, params?.arguments ?? {});
        return jsonRpcResult(id, { content: [{ type: "text", text }], isError: isError === true });
      } catch (error) {
        return jsonRpcResult(id, {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        });
      }
    }
    default:
      return jsonRpcError(id, -32601, `method not found: ${String(method)}`);
  }
}

let buffer = "";
let inFlight = 0;
let inputEnded = false;
const maybeExit = () => {
  if (inputEnded && inFlight === 0) process.exit(0);
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line === "") continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message === null || typeof message !== "object" || message.id === undefined) continue;
    inFlight += 1;
    void handleRequest(message)
      .then((response) => {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }, (error) => {
        process.stdout.write(`${JSON.stringify(jsonRpcError(message.id, -32603, String(error)))}\n`);
      })
      .finally(() => {
        inFlight -= 1;
        maybeExit();
      });
  }
});
process.stdin.on("end", () => {
  inputEnded = true;
  maybeExit();
});
