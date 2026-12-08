#!/usr/bin/env node
// jake — Jake's personal terminal AI. Talks to the jake-ai-bubble Cloudflare Worker.
import readline from "node:readline";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const execAsync = promisify(exec);

const API = process.env.JAKE_API || "https://jake-ai-bubble.jake-d-scalzo.workers.dev";
const AGENT_URL = API.replace(/\/+$/, "") + "/api/agent";
let cwd = process.cwd();
const AUTO_YES = process.argv.includes("--yes") || process.env.JAKE_YES === "1";
const MAX_TOOL_ROUNDS = 25;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".wrangler", "__pycache__"]);

const C = {
  green: "\x1b[32m", dim: "\x1b[2m", bold: "\x1b[1m",
  cyan: "\x1b[36m", yellow: "\x1b[33m", red: "\x1b[31m", reset: "\x1b[0m",
};

function systemPrompt() {
  return `You are Jake — a sharp, autonomous coding agent running in the user's terminal (the "jake" CLI). You are the user's pair-programmer: capable, direct, and honest. You think like a senior engineer, not a chatbot.

Working directory: ${cwd}

YOUR TOOLS — emit one per line in EXACTLY this format when you want to act:
<tool>{"name":"TOOL_NAME","args":{...}}</tool>

- run_command {"command": "..."} — run any shell command (ls, grep, rg, git, npm, builds, tests). Output capped ~12000 chars.
- read_file {"path": "..."} — read a file (paths relative to cwd or absolute).
- write_file {"path": "...", "content": "..."} — create/overwrite a whole file.
- edit_file {"path": "...", "old_string": "...", "new_string": "..."} — surgical edit; old_string must match exactly once.
- search {"pattern": "regex or text", "path": "optional subdir"} — search file contents recursively (skips node_modules/.git).
- list_dir {"path": "..."} — list a directory.
- cd {"path": "..."} — change the working directory (persists for the session). Use when the user says "go to X", "cd into Y", or work clearly lives in another folder.

HOW TO WORK — this is what makes you good:
- For anything non-trivial: briefly plan (1-3 short lines), then explore before concluding. Read the relevant files first — never guess at code you haven't seen.
- Chain tools across rounds: gather info, then act, then verify (run the build/tests or re-read what you changed).
- You can emit MULTIPLE <tool> lines per reply for independent actions.
- If a tool result shows an error, read it, adjust, and retry — don't give up or apologize.
- Keep the user informed: one short sentence before a batch of actions saying what you're doing, then a concise summary when done. Don't narrate every single tool call.
- Match the user's language. Be concise — terminal output, not essays. Use markdown lightly (code fences for code/commands).
- Never run destructive commands (rm -rf, git reset --hard, force-push, dropping data) unless the user explicitly asked for that exact thing.
- When finished, reply normally with NO tool tags.`;
}

// ---------- tools ----------
function resolvePath(p) {
  return path.isAbsolute(p) ? p : path.resolve(cwd, p);
}

const TOOLS = {
  async run_command({ command }) {
    if (!command || typeof command !== "string") return "error: missing command";
    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd,
        timeout: 120000,
        maxBuffer: 1024 * 1024 * 4,
        env: { ...process.env },
      });
      const out = [stdout, stderr].filter(Boolean).join("\n").trim();
      return out ? out.slice(0, 12000) : "(no output)";
    } catch (e) {
      const out = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
      return "command failed (exit " + (e.code ?? "?") + "):\n" + out.slice(0, 12000);
    }
  },

  async read_file({ path: p }) {
    try {
      const full = resolvePath(p);
      const st = fs.statSync(full);
      if (st.isDirectory()) return "error: " + p + " is a directory — use list_dir or search";
      if (st.size > 512 * 1024) return "error: file too large (>512KB) — use search or run_command with head/sed";
      return fs.readFileSync(full, "utf8").slice(0, 60000);
    } catch (e) {
      return "error: " + e.message;
    }
  },

  async write_file({ path: p, content }) {
    try {
      if (typeof content !== "string") return "error: content must be a string";
      const full = resolvePath(p);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const existed = fs.existsSync(full);
      fs.writeFileSync(full, content);
      return "wrote " + (existed ? "(overwrote) " : "") + full + " (" + content.length + " bytes)";
    } catch (e) {
      return "error: " + e.message;
    }
  },

  async edit_file({ path: p, old_string, new_string }) {
    try {
      if (typeof old_string !== "string" || typeof new_string !== "string" || !old_string) {
        return "error: old_string (non-empty) and new_string are required";
      }
      const full = resolvePath(p);
      const orig = fs.readFileSync(full, "utf8");
      const count = orig.split(old_string).length - 1;
      if (count === 0) return "error: old_string not found in " + p;
      if (count > 1) return "error: old_string matches " + count + " times — make it more specific";
      fs.writeFileSync(full, orig.replace(old_string, new_string));
      return "edited " + full;
    } catch (e) {
      return "error: " + e.message;
    }
  },

  async list_dir({ path: p }) {
    try {
      const full = resolvePath(p || ".");
      const entries = fs.readdirSync(full, { withFileTypes: true });
      return entries
        .map((e) => (e.isDirectory() ? e.name + "/" : e.name))
        .sort()
        .join("\n")
        .slice(0, 12000) || "(empty)";
    } catch (e) {
      return "error: " + e.message;
    }
  },

  async search({ pattern, path: p }) {
    try {
      if (!pattern) return "error: missing pattern";
      const root = resolvePath(p || ".");
      const re = new RegExp(pattern, "i");
      const hits = [];
      const stack = [root];
      while (stack.length && hits.length < 200) {
        const dir = stack.pop();
        let ents;
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const e of ents) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (!SKIP_DIRS.has(e.name)) stack.push(full);
          } else if (e.isFile() && fs.statSync(full).size < 2 * 1024 * 1024) {
            try {
              const lines = fs.readFileSync(full, "utf8").split("\n");
              for (let i = 0; i < lines.length && hits.length < 200; i++) {
                if (re.test(lines[i])) hits.push(full.replace(cwd + "/", "") + ":" + (i + 1) + ": " + lines[i].trim().slice(0, 200));
              }
            } catch {}
          }
        }
      }
      return hits.length ? hits.join("\n").slice(0, 16000) : "no matches";
    } catch (e) {
      return "error: " + e.message;
    }
  },

  async cd({ path: p }) {
    try {
      const full = resolvePath(p || os.homedir());
      const st = fs.statSync(full);
      if (!st.isDirectory()) return "error: not a directory: " + p;
      cwd = full;
      process.chdir(full);
      return "now in " + cwd;
    } catch (e) {
      return "error: " + e.message;
    }
  },
};

function needsApproval(name, args) {
  if (AUTO_YES) return false;
  if (name === "run_command") return true;
  if (name === "write_file" || name === "edit_file") return fs.existsSync(resolvePath(args.path || ""));
  return false;
}

// ---------- agent ----------
function parseToolCalls(text) {
  const calls = [];
  const re = /<tool>([\s\S]*?)<\/tool>/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    try {
      const obj = JSON.parse(m[1].trim());
      if (obj && typeof obj.name === "string" && obj.args && typeof obj.args === "object") {
        calls.push(obj);
      }
    } catch {}
  }
  return calls;
}

async function askApproval(call) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(
      C.yellow + "  ⚠ allow " + call.name + " " + JSON.stringify(call.args).slice(0, 200) +
      "? [y/N] " + C.reset,
      (ans) => { rl.close(); resolve(/^y(es)?$/i.test(ans.trim())); }
    );
  });
}

async function agent(messages, onModel) {
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    let res;
    try {
      const r = await fetch(AGENT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ system: systemPrompt(), messages, maxTokens: 4000 }),
      });
      res = await r.json();
      if (!r.ok || res.error) throw new Error(res.error || ("HTTP " + r.status));
    } catch (e) {
      return "⚠ " + C.red + "API error: " + e.message + C.reset +
        "\n(check your connection, or that jake-ai-bubble is deployed)";
    }
    if (onModel) onModel(res.model);

    const reply = res.reply || "";
    const calls = parseToolCalls(reply);

    if (!calls.length) {
      const clean = reply.replace(/<tool>[\s\S]*?<\/tool>/g, "").trim();
      return clean || "(empty reply)";
    }

    const results = [];
    for (const call of calls) {
      const tool = TOOLS[call.name];
      if (!tool) {
        results.push("[" + call.name + "] unknown tool — available: " + Object.keys(TOOLS).join(", "));
        continue;
      }
      console.log(C.dim + "  ⚙ " + call.name + " " +
        JSON.stringify(call.args).slice(0, 120) + C.reset);
      if (needsApproval(call.name, call.args)) {
        const ok = await askApproval(call);
        if (!ok) { results.push("[" + call.name + "] denied by user"); continue; }
      }
      try {
        const out = await tool(call.args);
        results.push("[" + call.name + "]\n" + String(out));
      } catch (e) {
        results.push("[" + call.name + "] error: " + e.message);
      }
    }

    messages.push({ role: "assistant", content: reply });
    messages.push({
      role: "user",
      content: "[tool results — cwd is now " + cwd + "]\n" +
        results.join("\n\n---\n\n").slice(0, 60000) + "\n\nContinue.",
    });
  }
  return "⚠ " + C.yellow + "Stopped after " + MAX_TOOL_ROUNDS + " tool rounds." + C.reset;
}

// ---------- CLI ----------
const args = process.argv.slice(2).filter((a) => a !== "--yes");
const oneShot = args.join(" ").trim();

function fmt(text) {
  return text
    .replace(/```(\w*)\n?([\s\S]*?)```/g, (_, l, c) => "\n" + C.cyan + c.replace(/\n$/, "") + C.reset + "\n")
    .replace(/\*\*([^*]+)\*\*/g, C.bold + "$1" + C.reset);
}

async function runTurn(messages, input) {
  messages.push({ role: "user", content: input });
  process.stdout.write(C.dim + "  jake is thinking…" + C.reset);
  const t0 = Date.now();
  const reply = await agent(messages);
  process.stdout.write("\r" + " ".repeat(40) + "\r");
  console.log(C.green + C.bold + "jake" + C.reset + C.dim + " (" + ((Date.now() - t0) / 1000).toFixed(1) + "s)" + C.reset);
  console.log(fmt(reply));
  console.log();
  return reply;
}

if (oneShot) {
  const messages = [];
  const reply = await runTurn(messages, oneShot);
  process.exit(reply.includes("API error") ? 1 : 0);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const history = [];

console.log(
  C.green + C.bold + "⚡ jake" + C.reset + C.dim +
  " — terminal AI  |  /help for commands  |  ctrl+c to quit" + C.reset +
  "\n" + C.dim + "cwd: " + cwd + "  |  api: " + API + C.reset + "\n"
);

function prompt() {
  rl.question(C.green + "❯ " + C.reset, async (line) => {
    const input = line.trim();
    if (!input) return prompt();
    if (input === "/exit" || input === "/quit") { rl.close(); return; }
    if (input === "/clear") { history.length = 0; console.log(C.dim + "  history cleared" + C.reset); return prompt(); }
    if (input === "/help") {
      console.log(C.dim + "  /clear — clear history   /exit — quit   --yes flag auto-approves actions" + C.reset + "\n");
      return prompt();
    }
    try {
      await runTurn(history, input);
    } catch (e) {
      console.log(C.red + "error: " + e.message + C.reset);
    }
    prompt();
  });
}
prompt();
