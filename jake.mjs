#!/usr/bin/env node
// jake — Jake's personal terminal AI agent. Talks to the jake-ai-bubble Cloudflare Worker.
import { exec } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

const execAsync = promisify(exec);

const API = (process.env.JAKE_API || "https://jake-ai-bubble.jake-d-scalzo.workers.dev").replace(/\/+$/, "");
const AGENT_URL = API + "/api/agent";
const MODELS_URL = API + "/api/models";
const VERSION = "2.2.0";

// ---------- layout: full terminal width, live-resize ----------
let W = 80;
let TOP = "", BOT = "";
let IN_CW = 20; // chars inside the input box
let resizeHook = null; // redraw callback while a UI owns the bottom dock
function layout() {
  W = Math.max(20, process.stdout.columns || 80);
  TOP = "╭" + "─".repeat(W - 2) + "╮";
  BOT = "╰" + "─".repeat(W - 2) + "╯";
  IN_CW = Math.max(8, W - 4);
}
layout();
process.stdout.on("resize", () => {
  layout();
  if (resizeHook) { try { resizeHook(); } catch {} }
});

let cwd = process.cwd();
const AUTO_YES = process.argv.includes("--yes") || process.env.JAKE_YES === "1";
const MAX_TOOL_ROUNDS = 25;
const MAX_RETRIES = 10;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".wrangler", "__pycache__", ".cache"]);

// ---------- coding model roster ----------
// Only models that write good code. Mirrors AGENT_MODELS in the
// jake-ai-bubble worker — keep the two lists in sync.
const CODING_MODELS = [
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/qwen/qwen2.5-coder-32b-instruct",
  "@cf/openai/gpt-oss-120b",
  "@cf/meta/llama-4-scout-17b-16e-instruct",
];
const DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const isCodingModel = (m) => CODING_MODELS.includes(m);

// permission mode: "default" asks, "bypass" auto-approves everything
// agent mode: "build" (full access) or "plan" (read-only investigation)
let mode = AUTO_YES ? "bypass" : "default";
let agentMode = "build";
let selectedModel = null; // null = auto fallback chain
let lastModel = null;
// type-ahead queue: messages typed while jake is working get answered next
const inputQueue = [];
let queueSuspended = false; // true while a dialog owns stdin
// live-turn interjection: messages sent while jake works go straight into
// the running conversation and abort the in-flight API call
let liveMessages = null;
let fetchCtl = null;   // { ac, userAbort } of the current API call
let retryWake = null;  // resolves an in-progress backoff sleep early
const stats = { toolCalls: 0, apiMs: 0, apiCalls: 0, startedAt: Date.now(), retries: 0 };

// ---------- colors (neon hacker palette) ----------
const C = {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m", italic: "\x1b[3m",
  hide: "\x1b[?25l", show: "\x1b[?25h", underline: "\x1b[4m",
  green: "\x1b[38;2;0;255;136m", cyan: "\x1b[38;2;0;220;255m",
  yellow: "\x1b[38;2;255;200;80m", red: "\x1b[38;2;255;90;90m",
  magenta: "\x1b[38;2;220;120;255m", orange: "\x1b[38;2;255;160;60m",
  violet: "\x1b[38;2;170;120;255m", pink: "\x1b[38;2;255;120;200m",
  gray: "\x1b[38;2;130;130;130m", white: "\x1b[38;2;240;240;240m",
  bgGreen: "\x1b[48;2;0;60;40m", bgCyan: "\x1b[48;2;0;50;60m",
};
// ---------- themes ----------
const THEMES = {
  phosphor: { // classic amber terminal
    green: "\x1b[38;2;255;176;0m", cyan: "\x1b[38;2;255;200;80m",
    yellow: "\x1b[38;2;255;220;120m", magenta: "\x1b[38;2;255;160;60m",
    orange: "\x1b[38;2;255;190;90m", violet: "\x1b[38;2;230;180;80m",
    pink: "\x1b[38;2;255;210;140m", gray: "\x1b[38;2;140;120;80m",
    white: "\x1b[38;2;240;220;180m",
  },
  neon: {
    green: "\x1b[38;2;0;255;136m", cyan: "\x1b[38;2;0;220;255m",
    yellow: "\x1b[38;2;255;200;80m", magenta: "\x1b[38;2;220;120;255m",
    orange: "\x1b[38;2;255;160;60m", violet: "\x1b[38;2;170;120;255m",
    pink: "\x1b[38;2;255;120;200m", gray: "\x1b[38;2;130;130;130m",
    white: "\x1b[38;2;240;240;240m",
  },
  ice: {
    green: "\x1b[38;2;80;220;255m", cyan: "\x1b[38;2;120;200;255m",
    yellow: "\x1b[38;2;160;230;255m", magenta: "\x1b[38;2;100;160;255m",
    orange: "\x1b[38;2;140;220;255m", violet: "\x1b[38;2;90;140;255m",
    pink: "\x1b[38;2;180;240;255m", gray: "\x1b[38;2;110;130;160m",
    white: "\x1b[38;2;230;240;255m",
  },
  synth: {
    green: "\x1b[38;2;0;255;170m", cyan: "\x1b[38;2;0;240;255m",
    yellow: "\x1b[38;2;255;190;90m", magenta: "\x1b[38;2;255;80;200m",
    orange: "\x1b[38;2;255;140;80m", violet: "\x1b[38;2;190;100;255m",
    pink: "\x1b[38;2;255;100;220m", gray: "\x1b[38;2;120;110;140m",
    white: "\x1b[38;2;235;225;255m",
  },
  mono: {
    green: "\x1b[38;2;255;255;255m", cyan: "\x1b[38;2;220;220;220m",
    yellow: "\x1b[38;2;200;200;200m", magenta: "\x1b[38;2;180;180;180m",
    orange: "\x1b[38;2;160;160;160m", violet: "\x1b[38;2;140;140;140m",
    pink: "\x1b[38;2;200;200;200m", gray: "\x1b[38;2;110;110;110m",
    white: "\x1b[38;2;240;240;240m",
  },
};
const THEME_NAMES = Object.keys(THEMES);
let themeName = "phosphor";
function setTheme(name) {
  if (THEMES[name]) { themeName = name; Object.assign(C, THEMES[name]); }
}
const NEON = [C.green, C.cyan, C.yellow, C.magenta, C.orange, C.violet, C.pink];

// ---------- box helpers ----------
function box(top, bottom, rows) {
  const inner = W - 4;
  const lines = [];
  lines.push(C.dim + top + C.reset);
  for (const r of rows) {
    const plain = r.replace(/\x1b\[[0-9;]*m/g, "");
    let vis = [...plain].length;
    let clipped = r;
    if (vis > inner) {
      // clip the visible text to fit, preserving ansi codes roughly
      let count = 0, cut = 0;
      for (let i = 0; i < r.length; i++) {
        if (r[i] === "\x1b") { i += r.indexOf("m", i) - i; continue; }
        if (++count > inner - 1) { cut = i; break; }
      }
      clipped = r.slice(0, cut) + C.reset + C.dim + "…" + C.reset;
      vis = inner;
    }
    lines.push(C.dim + "│" + C.reset + " " + clipped + " ".repeat(Math.max(0, inner - vis - 1)) + C.dim + "│" + C.reset);
  }
  lines.push(C.dim + bottom + C.reset);
  return lines.join("\n");
}
// TOP / BOT are rebuilt by layout() on every resize

function shortPath(p) {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}
function shortModel(m) {
  if (!m) return "auto";
  return m.replace("@cf/", "").replace("-instruct-fp8-fast", "").replace("-instruct", "").replace(/-\d+b.*$/, "").slice(0, 26);
}

// ---------- persistence (~/.jake) ----------
const JAKE_DIR = path.join(os.homedir(), ".jake");
const MEMORY_FILE = path.join(JAKE_DIR, "memory.md");
const CONFIG_FILE = path.join(JAKE_DIR, "config.json");
fs.mkdirSync(JAKE_DIR, { recursive: true });
// self-backup: keep a copy in ~/.jake so the UI can be restored if the folder is lost
try {
  const self = fileURLToPath(import.meta.url);
  fs.copyFileSync(self, path.join(JAKE_DIR, "jake.mjs.bak"));
} catch {}
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); } catch { return {}; }
}
function saveConfig(cfg) {
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2)); } catch {}
}
const savedCfg = loadConfig();
// explicit /model pick wins — but only coding models are allowed. "auto"
// (null) stays auto; stale picks of weak models migrate to a good one.
const goodModel = (m) => (isCodingModel(m) ? m : null);
if (savedCfg.model === null) selectedModel = null; // user explicitly chose auto
else selectedModel = goodModel(savedCfg.model) || goodModel(savedCfg.lastModel) || DEFAULT_MODEL;
setTheme(savedCfg.theme && THEMES[savedCfg.theme] ? savedCfg.theme : "phosphor");

function memoryText() {
  try { return fs.readFileSync(MEMORY_FILE, "utf8").trim(); } catch { return ""; }
}
function remember(fact) {
  const cur = memoryText();
  const line = "- " + fact.trim();
  if (cur.includes(line.slice(2))) return false;
  fs.appendFileSync(MEMORY_FILE, (cur ? "\n" : "") + line + "\n");
  return true;
}

// ---------- project context ----------
function projectContext() {
  const out = [];
  for (const name of ["JAKE.md", "AGENTS.md", "CLAUDE.md", "README.md"]) {
    try {
      const full = path.join(cwd, name);
      const st = fs.statSync(full);
      if (st.isFile() && st.size < 20000) {
        const txt = fs.readFileSync(full, "utf8").slice(0, 2000);
        out.push("--- " + name + " ---\n" + txt);
        if (out.join("\n").length > 5000) break;
      }
    } catch {}
  }
  return out.join("\n\n").slice(0, 6000);
}

// ---------- banner ----------
const GLYPHS = {
  J: ["     ██╗ ", "     ██║ ", "     ██║ ", "██   ██║", "╚█████╔╝", " ╚════╝ "],
  A: [" █████╗ ", "██╔══██╗", "███████║", "██╔══██║", "██║  ██║", "╚═╝  ╚═╝"],
  K: ["██╗  ██╗", "██║ ██╔╝", "█████╔╝ ", "██╔═██╗ ", "██║  ██╗", "╚═╝  ╚═╝"],
  E: ["███████╗", "██╔════╝", "█████╗  ", "██╔══╝  ", "███████╗", "╚══════╝"],
  C: [" ██████╗ ", "██╔════╝", "██║     ", "██║     ", "╚██████╗", " ╚═════╝"],
  L: ["██╗     ", "██║     ", "██║     ", "██║     ", "███████╗", "╚══════╝"],
  I: ["██╗", "██║", "██║", "██║", "██║", "╚═╝"],
};
function wordmark(word) {
  const cols = [...word].map((ch) => GLYPHS[ch]);
  if (cols.some((c) => !c)) return null;
  const w = cols.map((c) => Math.max(...c.map((r) => r.length)));
  const rows = [];
  for (let r = 0; r < 6; r++) rows.push(cols.map((c, i) => c[r].padEnd(w[i])).join("  "));
  return rows;
}
const LOGO = wordmark("JAKE");
const CLI_MARK = wordmark("CLI");
const LOGO_COLORS = [C.green, C.cyan, C.green, C.cyan, C.green, C.cyan];

function banner() {
  console.log();
  const rows = [];
  if (LOGO) {
    const lines = LOGO.slice();
    if (CLI_MARK) {
      for (let i = 0; i < 6; i++) {
        const cliRow = CLI_MARK[i].replace(/ +$/, "");
        if (cliRow) lines[i] = lines[i].padEnd(lines[i].length + 4) + cliRow;
      }
    }
    lines.forEach((l, i) => rows.push(LOGO_COLORS[i] + C.bold + l.replace(/ +$/, "") + C.reset));
  }
  rows.push("");
  rows.push("  " + C.bold + C.white + "JAKE CLI" + C.reset + " " + C.dim + "v" + VERSION + C.reset + "  " + C.gray + "·  " + C.dim + "neural terminal agent" + C.reset);
  rows.push("");
  rows.push("  " + C.dim + "model: " + C.cyan + (selectedModel ? selectedModel : "auto (best available)") + C.reset +
    "   " + C.dim + "mode: " + C.yellow + agentMode + C.reset + " / " + C.yellow + mode + C.reset);
  rows.push("  " + C.dim + "cwd:   " + C.white + shortPath(cwd) + C.reset);
  rows.push("");
  rows.push("  " + C.dim + C.yellow + "●" + C.reset + C.dim + " / commands · /build /plan · /models · jake --yes = auto-approve" + C.reset);
  console.log(box(TOP, BOT, rows));
  console.log();
}

// ---------- markdown-lite renderer (word-wrapped, never splits words) ----------
const ANSI_RE = /\x1b\[[0-9;]*m/g;
function visLen(s) { return [...s.replace(ANSI_RE, "")].length; }

// rows a set of printed lines occupies AFTER terminal reflow at current width —
// full-width borders wrap into multiple rows when the window shrinks
function occupiedRows(lines) {
  let n = 0;
  for (const l of lines) n += Math.max(1, Math.ceil(visLen(l) / Math.max(1, W)));
  return n;
}

function inline(s) {
  return s
    .replace(/\*\*([^*]+)\*\*/g, C.bold + "$1" + C.reset)
    .replace(/`([^`\n]+)`/g, C.cyan + C.bold + "$1" + C.reset);
}

// Greedy word wrap. Words are never split — unless a single word is longer
// than the line, in which case it is hyphen-broken ("clo-" / "dflare").
function wrapWords(text, width) {
  const wlen = (s) => [...s].length;
  const out = [];
  let cur = "";
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (wlen(word) > width) {
      if (cur) { out.push(cur); cur = ""; }
      let rest = word;
      while (wlen(rest) > width) {
        const chars = [...rest];
        out.push(chars.slice(0, Math.max(1, width - 1)).join("") + "-");
        rest = chars.slice(Math.max(1, width - 1)).join("");
      }
      cur = rest;
      continue;
    }
    if (!cur) cur = word;
    else if (wlen(cur) + 1 + wlen(word) <= width) cur += " " + word;
    else { out.push(cur); cur = word; }
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

function fmtProse(text) {
  const width = Math.max(12, Math.min(W - 2, 110));
  const out = [];
  for (const raw of String(text).split("\n")) {
    if (!raw.trim()) { out.push(""); continue; }
    let m, content = raw, fp = "", cp = "", style = (s) => s, w = width;
    if ((m = raw.match(/^\s{0,3}#{1,6}\s+(.*)$/))) {
      content = m[1];
      style = (s) => C.bold + C.green + s + C.reset;
    } else if ((m = raw.match(/^\s*[-*•]\s+(.*)$/))) {
      content = m[1]; fp = C.green + "▸ " + C.reset; cp = "  "; w = width - 2;
    } else if ((m = raw.match(/^\s*>\s?(.*)$/))) {
      content = m[1]; fp = C.gray + "│ " + C.reset; cp = C.gray + "│ " + C.reset; w = width - 2;
    } else if (/^\s*([-*_])\1{2,}\s*$/.test(raw)) {
      out.push(C.dim + "─".repeat(Math.min(width, 60)) + C.reset);
      continue;
    }
    const lines = wrapWords(content, Math.max(8, w - visLen(fp) - visLen(cp)));
    lines.forEach((l, i) => out.push((i === 0 ? fp : cp) + style(inline(l)) + C.reset));
  }
  return out.join("\n") + "\n";
}

function fmt(text) {
  const parts = String(text).split(/(```[\s\S]*?(?:```|$))/g);
  let out = "";
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("```")) {
      const langM = part.match(/^```([^\n`]*)/);
      const lang = langM ? langM[1].trim() : "";
      const body = part.replace(/^```[^\n]*\n?/, "").replace(/```$/, "");
      const lines = body.replace(/\n$/, "").split("\n");
      const w = Math.max(10, Math.min(W - 6, Math.max(24, ...lines.map((l) => l.length)) + 2));
      const bar = "─".repeat(Math.max(4, w - (lang ? lang.length + 5 : 4)));
      out += "\n" + C.dim + "  ╭─ " + (lang ? C.cyan + lang + C.dim + " " : "") + bar + "╮" + C.reset + "\n";
      for (const l of lines) {
        out += C.dim + "  │" + C.reset + " " + C.white + l + " ".repeat(Math.max(0, w - 1 - l.length)) + C.dim + "│" + C.reset + "\n";
      }
      out += C.dim + "  ╰" + "─".repeat(w) + "╯" + C.reset + "\n";
    } else {
      out += fmtProse(part);
    }
  }
  return out.replace(/\n{3,}/g, "\n\n");
}

// ---------- loader: spinning image (or text fallback) ----------
// Put an image at ~/.jake/cat.png (or .jpg/.gif/.webp) — or set JAKE_IMAGE —
// and jake renders it as a spinning truecolor image while it works.
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⦠", "⦧", "⦇", "⦏"];
let activity = "thinking";
let activityAt = Date.now();
function setActivity(s) { activity = s; activityAt = Date.now(); }
let IMG = null; // { frames: [{w,h,px,rows}], cols }
let imgLoading = null;

// Cat frames: drop cat-open.png + cat-closed.png (or cat1/cat2, cat-a/cat-b)
// in ~/.jake/ for a blinking animation; a single cat.png works too (static).
const IMG_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp"];
function findCatFrames() {
  if (process.env.JAKE_IMAGE && fs.existsSync(process.env.JAKE_IMAGE)) return [process.env.JAKE_IMAGE];
  for (const [a, b] of [["cat-open", "cat-closed"], ["cat1", "cat2"], ["cat-a", "cat-b"]]) {
    for (const ext of IMG_EXTS) {
      const pa = path.join(JAKE_DIR, a + "." + ext);
      const pb = path.join(JAKE_DIR, b + "." + ext);
      if (fs.existsSync(pa) && fs.existsSync(pb)) return [pa, pb];
    }
  }
  for (const ext of IMG_EXTS) {
    const p = path.join(JAKE_DIR, "cat." + ext);
    if (fs.existsSync(p)) return [p];
  }
  return [];
}

function execFileP(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15000 }, (e, stdout, stderr) => {
      if (e) reject(new Error(stderr || e.message)); else resolve(stdout);
    });
  });
}

// BMP is trivial to parse (uncompressed pixels) — sips converts anything to it.
function parseBmp(buf) {
  if (buf.length < 54 || buf.toString("ascii", 0, 2) !== "BM") return null;
  const dataOff = buf.readUInt32LE(10);
  const dibSize = buf.readUInt32LE(14);
  const w = buf.readInt32LE(18);
  const hRaw = buf.readInt32LE(22);
  const topDown = hRaw < 0;
  const h = Math.abs(hRaw);
  const bpp = buf.readUInt16LE(28);
  const comp = buf.readUInt32LE(30);
  if (comp !== 0 || (bpp !== 24 && bpp !== 32) || w <= 0 || h <= 0) return null;
  const bytesPP = bpp / 8;
  const stride = Math.ceil((w * bytesPP) / 4) * 4;
  const px = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const srcY = topDown ? y : h - 1 - y;
    const row = dataOff + srcY * stride;
    for (let x = 0; x < w; x++) {
      const si = row + x * bytesPP;
      const di = (y * w + x) * 3;
      px[di] = buf[si + 2]; px[di + 1] = buf[si + 1]; px[di + 2] = buf[si]; // BGR -> RGB
    }
  }
  return { w, h, px };
}

async function loadCatImage() {
  const paths = findCatFrames();
  if (!paths.length) return;
  try {
    // terminal cell is ~twice as tall as wide → half-block chars need 1:2 pixel aspect
    const COLS = Math.max(14, Math.min(30, Math.floor((W - 10) / 2)));
    const dims = await execFileP("sips", ["-g", "pixelWidth", "-g", "pixelHeight", paths[0]]);
    const iw = parseInt((dims.match(/pixelWidth:\s*(\d+)/) || [])[1], 10);
    const ih = parseInt((dims.match(/pixelHeight:\s*(\d+)/) || [])[1], 10);
    if (!iw || !ih) return;
    let ph = Math.round(COLS * (ih / iw) * 0.5) * 2;
    ph = Math.max(8, Math.min(44, ph));
    const pw = COLS;
    const frames = [];
    for (let i = 0; i < paths.length; i++) {
      const bmpPath = path.join(JAKE_DIR, "cat-frame-" + i + ".bmp");
      await execFileP("sips", ["-s", "format", "bmp", "-z", String(ph), String(pw), paths[i], "--out", bmpPath]);
      const parsed = parseBmp(fs.readFileSync(bmpPath));
      if (parsed && parsed.w === pw && parsed.h === ph) {
        frames.push({ w: pw, h: ph, px: parsed.px, rows: ph / 2 });
      }
    }
    if (frames.length) IMG = { frames, cols: pw };
  } catch {}
}
imgLoading = loadCatImage();

function hexFg(rgb, i) {
  return "\x1b[38;2;" + rgb[i] + ";" + rgb[i + 1] + ";" + rgb[i + 2] + "m";
}
function hexBg(rgb, i) {
  return "\x1b[48;2;" + rgb[i] + ";" + rgb[i + 1] + ";" + rgb[i + 2] + "m";
}

// rotate pixel buffer by angle (radians), nearest neighbor, black outside
function rotatePixels(img, angle) {
  const { w, h, px } = img;
  const out = new Uint8Array(w * h * 3);
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const cx = (w - 1) / 2, cy = (h - 1) / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx, dy = y - cy;
      const sx = Math.round(cx + dx * cos + dy * sin);
      const sy = Math.round(cy - dx * sin + dy * cos);
      const di = (y * w + x) * 3;
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
        const si = (sy * w + sx) * 3;
        out[di] = px[si]; out[di + 1] = px[si + 1]; out[di + 2] = px[si + 2];
      }
    }
  }
  return out;
}

function drawLoader(frame) {
  const s = ((Date.now() - activityAt) / 1000).toFixed(0);
  const queued = inputQueue.length ? C.dim + " · " + inputQueue.length + " queued" + C.reset : "";
  const status = C.dim + "  " + C.cyan + activity + C.reset + C.dim + " · " + s + "s" + queued + C.reset;
  if (IMG) {
    // alternate frames ~3x/sec → blink / ear wiggle when two images are provided
    const f = IMG.frames.length > 1 ? IMG.frames[Math.floor(Date.now() / 320) % IMG.frames.length] : IMG.frames[0];
    const lines = [""];
    for (let r = 0; r < f.rows; r++) {
      let line = "  ";
      for (let c = 0; c < f.w; c++) {
        const ti = ((2 * r) * f.w + c) * 3;
        const bi = ((2 * r + 1) * f.w + c) * 3;
        line += hexFg(f.px, ti) + hexBg(f.px, bi) + "▀" + C.reset;
      }
      lines.push(line);
    }
    lines.push("", status);
    return lines;
  }
  // text fallback: clean spinner
  const spin = SPIN[frame % SPIN.length];
  return ["", "  " + C.cyan + spin + C.reset + "  " + C.white + activity + C.reset + C.dim + " · " + s + "s" + queued + C.reset, ""];
}

// ---------- status bar ----------
function statusBar() {
  console.log(statusLine());
}

// ---------- permission dialog ----------
function isTTY() { return process.stdin.isTTY && process.stdout.isTTY; }

const PERM_OPTIONS = [
  { key: "1", label: "Allow once", hint: "run this action" },
  { key: "2", label: "Deny", hint: "skip this action" },
  { key: "3", label: "Bypass permissions", hint: "auto-allow everything this session" },
];

function wrapDetail(detail, inner) {
  const words = String(detail).split(" ");
  const lines = [];
  let cur = "";
  for (const wd of words) {
    if ((cur + " " + wd).trim().length > inner) { if (cur.trim()) lines.push(cur.trim()); cur = wd; }
    else cur += " " + wd;
  }
  if (cur.trim()) lines.push(cur.trim());
  return lines;
}

function permBoxRows(sel, finalIdx, title, detail) {
  const rows = [];
  rows.push("  " + C.yellow + C.bold + "⚠ " + title + C.reset);
  rows.push("");
  if (detail) {
    for (const l of wrapDetail(detail, W - 10)) rows.push(C.dim + "  " + l + C.reset);
    rows.push("");
  }
  PERM_OPTIONS.forEach((o, i) => {
    const active = finalIdx == null ? i === sel : i === finalIdx;
    const ptr = active ? C.cyan + "●" + C.reset : C.dim + " " + C.reset;
    const style = active ? C.white + C.bold : C.gray;
    rows.push("  " + ptr + " " + C.dim + o.key + "." + C.reset + "  " +
      style + o.label + C.reset + C.dim + "   — " + o.hint + C.reset);
  });
  rows.push("");
  rows.push("  " + C.dim + "↑↓ select · enter confirm · 1/2/3 quick pick" + C.reset);
  return rows;
}

async function chooseDialog(title, detail) {
  if (!isTTY()) return 0;
  return new Promise((resolve) => {
    let sel = 0;
    const n = PERM_OPTIONS.length;
    let lastLines = null, first = true;

    const draw = (finalIdx) => {
      const txt = box(TOP, BOT, permBoxRows(sel, finalIdx, title, detail));
      const ls = txt.split("\n");
      const h = lastLines ? occupiedRows(lastLines) : 0;
      if (h) {
        process.stdout.write("\x1b[" + h + "A");
        for (let i = 0; i < h; i++) process.stdout.write("\x1b[2K\n");
        process.stdout.write("\x1b[" + h + "A");
      }
      process.stdout.write((first ? "\n" : "") + txt + "\n");
      first = false;
      lastLines = ls;
    };

    process.stdout.write(C.hide);
    process.stdin.setRawMode(true);
    queueSuspended = true;
    suspendDock();
    const prevHook = resizeHook;
    resizeHook = draw;
    draw();

    const finish = (idx) => {
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode(false);
      resizeHook = prevHook || null;
      if (dock) process.stdin.setRawMode(true); // dock keeps raw mode while it lives
      queueSuspended = false;
      process.stdout.write(C.show);
      draw(idx);
      resumeDock();
      resolve(idx);
    };
    const onData = (chunk) => {
      const s = chunk.toString();
      if (s.includes("\x1b[B") || s === "j") sel = (sel + 1) % n;
      else if (s.includes("\x1b[A") || s === "k") sel = (sel + n - 1) % n;
      else if (s === "\r" || s === "\n") return finish(sel);
      else if (s === "1") return finish(0);
      else if (s === "2") return finish(1);
      else if (s === "3") return finish(2);
      else return;
      draw();
    };
    process.stdin.on("data", onData);
  });
}

async function approve(name, args) {
  if (mode === "bypass" || AUTO_YES) return true;
  const friendly = {
    run_command: "run a shell command",
    write_file: "write a file",
    edit_file: "edit a file",
  }[name] || name;
  const idx = await chooseDialog("Jake wants to " + friendly, name + " " + JSON.stringify(args || {}).slice(0, 300));
  if (idx === 2) {
    mode = "bypass";
    emit("\n" + C.yellow + C.bold + "  ⚡ bypass mode on — actions auto-approved" + C.reset + "\n");
    return true;
  }
  return idx === 0;
}

// generic boxed choice dialog: options = [{label, hint}], returns index or -1 (esc)
function choiceDialog(title, options, defaultIdx = 0) {
  if (!isTTY()) return Promise.resolve(defaultIdx);
  return new Promise((resolve) => {
    let sel = defaultIdx;
    const n = options.length;
    const rows = () => {
      const r = ["  " + C.yellow + C.bold + title + C.reset, ""];
      options.forEach((o, i) => {
        const active = i === sel;
        const ptr = active ? C.cyan + "●" + C.reset : C.dim + " " + C.reset;
        r.push("  " + ptr + " " + C.dim + (i + 1) + "." + C.reset + "  " +
          (active ? C.white + C.bold : C.gray) + o.label + C.reset +
          (o.hint ? C.dim + "   — " + o.hint + C.reset : ""));
      });
      r.push("");
      r.push("  " + C.dim + "↑↓/jk select · enter confirm · esc cancel" + C.reset);
      return r;
    };
    let lastLines = null, first = true;
    const draw = () => {
      const txt = box(TOP, BOT, rows());
      const ls = txt.split("\n");
      const h = lastLines ? occupiedRows(lastLines) : 0;
      if (h) {
        process.stdout.write("\x1b[" + h + "A");
        for (let i = 0; i < h; i++) process.stdout.write("\x1b[2K\n");
        process.stdout.write("\x1b[" + h + "A");
      }
      process.stdout.write((first ? "\n" : "") + txt + "\n");
      first = false;
      lastLines = ls;
    };
    process.stdout.write(C.hide);
    process.stdin.setRawMode(true);
    queueSuspended = true;
    suspendDock();
    const prevHook = resizeHook;
    resizeHook = draw;
    draw();
    const finish = (idx) => {
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode(false);
      resizeHook = prevHook || null;
      if (dock) process.stdin.setRawMode(true);
      queueSuspended = false;
      process.stdout.write(C.show);
      draw();
      resumeDock();
      resolve(idx);
    };
    const onData = (chunk) => {
      const s = chunk.toString();
      if (s === "\x1b") return finish(-1);
      if (s.includes("\x1b[B") || s === "j") sel = (sel + 1) % n;
      else if (s.includes("\x1b[A") || s === "k") sel = (sel + n - 1) % n;
      else if (s === "\r" || s === "\n") return finish(sel);
      else if (s === "1" || s === "y" || s === "Y") return finish(0);
      else if (s === "2" || s === "n" || s === "N") return finish(1);
      else return;
      draw();
    };
    process.stdin.on("data", onData);
  });
}

async function confirmQuit() {
  const idx = await choiceDialog("⚠  Are you sure you want to quit?", [
    { label: "Yes, quit", hint: "exit jake" },
    { label: "No, keep going", hint: "back to what you were doing" },
  ], 0);
  return idx === 0; // true = really quit
}

// ---------- tools ----------
function resolvePath(p) {
  return path.isAbsolute(p) ? p : path.resolve(cwd, p);
}

// line-diff stat via git (--no-index), e.g. "+12 -3"
async function diffStat(oldText, newText) {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jake-diff-"));
    const a = path.join(dir, "a"), b = path.join(dir, "b");
    fs.writeFileSync(a, oldText ?? "");
    fs.writeFileSync(b, newText ?? "");
    let out = "";
    try {
      const r = await execAsync(`git diff --no-index --numstat "${a}" "${b}"`, { timeout: 10000 });
      out = r.stdout;
    } catch (e) { out = e.stdout || ""; }
    fs.rmSync(dir, { recursive: true, force: true });
    const m = out.trim().match(/^(\d+)\s+(\d+)/m);
    if (!m) return oldText == null ? `+${String(newText ?? "").split("\n").length}` : "";
    const add = +m[1], del = +m[2];
    return (add || del) ? `+${add} -${del}` : "";
  } catch { return ""; }
}

const READ_ONLY = new Set(["read_file", "list_dir", "search", "cd"]);
const PLAN_BLOCKED = new Set(["write_file", "edit_file", "run_command"]);

// tools return { text, stat } — stat = { verb, target, diff? } for the ✓ line
const TOOLS = {
  async run_command({ command }) {
    if (!command || typeof command !== "string") return { text: "error: missing command" };
    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd, timeout: 180000, maxBuffer: 1024 * 1024 * 4, env: { ...process.env },
      });
      const out = [stdout, stderr].filter(Boolean).join("\n").trim();
      return { text: out ? out.slice(0, 12000) : "(no output)", stat: { verb: "ran", target: command } };
    } catch (e) {
      const out = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
      return { text: "command failed (exit " + (e.code ?? "?") + "):\n" + out.slice(0, 12000), stat: { verb: "ran", target: command } };
    }
  },

  async read_file({ path: p }) {
    try {
      const full = resolvePath(p);
      const st = fs.statSync(full);
      if (st.isDirectory()) return { text: "error: " + p + " is a directory — use list_dir or search" };
      if (st.size > 512 * 1024) return { text: "error: file too large (>512KB)" };
      return { text: fs.readFileSync(full, "utf8").slice(0, 60000), stat: { verb: "read", target: shortPath(full) } };
    } catch (e) { return { text: "error: " + e.message }; }
  },

  async write_file({ path: p, content }) {
    try {
      if (typeof content !== "string") return { text: "error: content must be a string" };
      const full = resolvePath(p);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      let oldText = null;
      try { oldText = fs.readFileSync(full, "utf8"); } catch {}
      fs.writeFileSync(full, content);
      const diff = await diffStat(oldText, content);
      const verb = oldText == null ? "wrote" : "updated";
      return { text: verb + " " + full + " (" + content.length + " bytes)", stat: { verb, target: shortPath(full), diff } };
    } catch (e) { return { text: "error: " + e.message }; }
  },

  async edit_file({ path: p, old_string, new_string }) {
    try {
      if (typeof old_string !== "string" || typeof new_string !== "string" || !old_string) {
        return { text: "error: old_string (non-empty) and new_string are required" };
      }
      const full = resolvePath(p);
      const orig = fs.readFileSync(full, "utf8");
      const count = orig.split(old_string).length - 1;
      if (count === 0) return { text: "error: old_string not found in " + p };
      if (count > 1) return { text: "error: old_string matches " + count + " times — be more specific" };
      const updated = orig.replace(old_string, new_string);
      fs.writeFileSync(full, updated);
      const diff = await diffStat(orig, updated);
      return { text: "edited " + full, stat: { verb: "edited", target: shortPath(full), diff } };
    } catch (e) { return { text: "error: " + e.message }; }
  },

  async list_dir({ path: p }) {
    try {
      const full = resolvePath(p || ".");
      const entries = fs.readdirSync(full, { withFileTypes: true });
      const txt = entries.map((e) => (e.isDirectory() ? e.name + "/" : e.name)).sort().join("\n").slice(0, 12000) || "(empty)";
      return { text: txt, stat: { verb: "listed", target: shortPath(full) } };
    } catch (e) { return { text: "error: " + e.message }; }
  },

  async search({ pattern, path: p }) {
    try {
      if (!pattern) return { text: "error: missing pattern" };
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
          } else if (e.isFile()) {
            try {
              const sz = fs.statSync(full).size;
              if (sz > 2 * 1024 * 1024) continue;
              const lines = fs.readFileSync(full, "utf8").split("\n");
              for (let i = 0; i < lines.length && hits.length < 200; i++) {
                if (re.test(lines[i])) hits.push(full.replace(cwd + "/", "") + ":" + (i + 1) + ": " + lines[i].trim().slice(0, 200));
              }
            } catch {}
          }
        }
      }
      return { text: hits.length ? hits.join("\n").slice(0, 16000) : "no matches", stat: { verb: "searched", target: JSON.stringify(pattern) } };
    } catch (e) { return { text: "error: " + e.message }; }
  },

  async cd({ path: p }) {
    try {
      const full = resolvePath(p || os.homedir());
      if (!fs.statSync(full).isDirectory()) return { text: "error: not a directory: " + p };
      cwd = full;
      process.chdir(full);
      return { text: "now in " + cwd, stat: { verb: "cd", target: shortPath(cwd) } };
    } catch (e) { return { text: "error: " + e.message }; }
  },
};

function needsApproval(name) {
  if (agentMode === "plan" && PLAN_BLOCKED.has(name)) return false; // blocked earlier anyway
  if (mode === "bypass" || AUTO_YES) return false;
  return !READ_ONLY.has(name);
}

// ---------- agent ----------
function parseToolCalls(text) {
  const calls = [];
  const re = /<tool>([\s\S]*?)<\/tool>/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    try {
      const obj = JSON.parse(m[1].trim());
      if (obj && typeof obj.name === "string" && obj.args && typeof obj.args === "object") calls.push(obj);
    } catch {}
  }
  return calls;
}
// also catch bare {"name":...} json tool calls some models emit
function parseLooseToolCalls(text) {
  const calls = [];
  const re = /\{"name"\s*:\s*"(run_command|read_file|write_file|edit_file|list_dir|search|cd)"\s*,\s*"args"\s*:\s*(\{[\s\S]*?\})\s*\}/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    try {
      const args = JSON.parse(m[2]);
      calls.push({ name: m[1], args });
    } catch {}
  }
  return calls;
}
function allToolCalls(text) {
  const a = parseToolCalls(text);
  if (a.length) return a;
  return parseLooseToolCalls(text);
}
function stripToolTags(text) {
  return text
    .replace(/<tool>[\s\S]*?<\/tool>/g, "")
    .replace(/\{"name"\s*:\s*"(run_command|read_file|write_file|edit_file|list_dir|search|cd)"[\s\S]*?\}\s*\}/g, "")
    .trim();
}

function systemPrompt() {
  const mem = memoryText();
  const proj = projectContext();
  const planNote = agentMode === "plan"
    ? `\nPLAN MODE — READ-ONLY. You may ONLY use: read_file, list_dir, search, cd. Shell commands (run_command), write_file, and edit_file are HARD-BLOCKED — they will fail. For "ls"/"list files"/"what's in this dir" use list_dir, never run_command. Investigate thoroughly, then produce a clear step-by-step implementation plan the user can approve. End with the plan.`
    : "";
  return `You are Jake — an elite autonomous coding agent running in the user's terminal (the "jake" CLI). You are their pair-programmer: sharp, direct, honest, and genuinely good at engineering. Think like a senior dev, not a chatbot.

Working directory: ${cwd}
OS: macOS. Shell: zsh. Node.js available.${planNote}

TOOLS — emit one per line in EXACTLY this format:
<tool>{"name":"TOOL_NAME","args":{...}}</tool>

- run_command {"command": "..."} — any shell command. Output capped ~12000 chars.
- read_file {"path": "..."} — read a file (relative to cwd or absolute).
- write_file {"path": "...", "content": "..."} — create/overwrite a whole file.
- edit_file {"path": "...", "old_string": "...", "new_string": "..."} — surgical edit; old_string must match exactly once.
- search {"pattern": "regex or text", "path": "optional subdir"} — recursive content search (skips node_modules/.git).
- list_dir {"path": "..."} — list a directory.
- cd {"path": "..."} — change working directory (persists). Use for "go to X".

HOW TO WORK:
- Do EXACTLY what the user asks — nothing more, nothing less. For "list files" just list them; don't read or modify anything else. Never create/edit files or run commands the task doesn't require.
- Non-trivial tasks: state a short plan (1-4 lines, e.g. "1. make index.html  2. add game.js  3. add style.css"), then execute it step by step.
- CODE QUALITY — your work is judged on whether the code actually runs:
  - Before editing an existing file, read_file it first — never edit blind. For new files in a project, check package.json / config / neighboring files and match the existing stack and style.
  - write_file content must be COMPLETE and runnable — no placeholders, no "// rest of code", no TODO stubs unless the user asked for them.
  - Prefer edit_file for small changes; write_file for new files or large rewrites.
  - After writing or changing code, VERIFY: run the build, tests, linter, or the program itself with run_command. If it fails, read the error and fix it before saying you're done. Never claim success you haven't checked.
  - Write modern, idiomatic code for the language — no deprecated APIs, no dead code, handle errors at the right boundaries.
- For simple questions use the FEWEST tool calls possible — often just one.
- QUESTIONS ABOUT THIS PROJECT/CODE — never answer from memory or guessing. First do 1-3 quick read-only calls (list_dir to see the layout, read_file on the relevant file, search for the thing asked about), THEN answer based on what you actually saw. Cite the file/line when it helps. If it's a general knowledge question unrelated to the code, just answer directly — no tools needed.
- Chain tools across rounds: gather → act → verify (run builds/tests or re-read your changes).
- Multiple <tool> lines per reply are allowed for independent actions — batch them.
- On tool errors: read the error, adjust, retry differently. Never give up or apologize.
- Keep the user informed: ONE short sentence before a batch of actions describing what you're doing, then a concise summary when done. Don't narrate every call.
- The user types fast and makes LOTS of typos (split words like "th erest", missing letters, wrong words) — ALWAYS infer intent from context and never ask for clarification on obvious cases. If a request is ambiguous even after guessing, make your best guess and say what you assumed.
- Match the user's language. Be concise — this is a terminal. Markdown ok; use code fences for code.
- FORMATTING — answers should look clean in a terminal:
  - Lists (files, steps, options): ONE item per line, never comma-separated inline.
  - Short intro line → blank line → the list → blank line → a one-line wrap-up naming the path/thing.
  - Example — "list files here" → "here are all the files:" ⏎ index.html ⏎ main.js ⏎ style.css ⏎ ⏎ "that's everything in ~/Desktop/AllCode"
  - No headers, no tables, no fluff — just the answer, nicely spaced.
- Never run destructive commands (rm -rf, git reset --hard, dropping data) unless the user explicitly asked for that exact thing.
- MEMORY: only use saved memories when directly relevant to the current request. If the user shares a durable fact about themselves (name, projects, preferences), save it by ending a reply with <memory>the fact</memory> on its own line. Only stable facts, not task details.
- When finished, reply normally with NO tool tags.` +
    (mem ? `\n\nMEMORY about the user (facts you've saved before):\n${mem.slice(0, 2500)}` : "") +
    (proj ? `\n\nPROJECT CONTEXT (files in cwd):\n${proj}` : "");
}

async function fetchAgent(messages, retriesLeft) {
  const body = {
    system: systemPrompt(),
    messages,
    maxTokens: 4000,
  };
  if (selectedModel) body.model = selectedModel;
  const ac = new AbortController();
  const ctl = { ac, userAbort: false };
  fetchCtl = ctl;
  const timer = setTimeout(() => ac.abort(), 150000);
  try {
    const r = await fetch(AGENT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    const res = await r.json().catch(() => ({}));
    if (!r.ok || res.error) {
      const err = new Error(res.error || ("HTTP " + r.status));
      err.status = r.status;
      err.retryable = r.status === 429 || r.status >= 500;
      throw err;
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

// user typed a message while jake is mid-task: inject it into the live
// conversation, abort the in-flight call, and skip any backoff sleep
function interruptAgent(text) {
  if (!liveMessages) return false;
  liveMessages.push({
    role: "user",
    content: "[the user sent this while you were working — read it now and adjust what you're doing]: " + text,
  });
  if (fetchCtl && fetchCtl.ac) {
    fetchCtl.userAbort = true;
    try { fetchCtl.ac.abort(); } catch {}
  }
  if (retryWake) { try { retryWake(); } catch {} }
  return true;
}

// Retries with exponential backoff — keeps working through rate limits / busy models.
async function callAgent(messages) {
  let delay = 2000;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    stats.apiCalls++;
    try {
      const res = await fetchAgent(messages);
      stats.retries += attempt - 1;
      return res;
    } catch (e) {
      if (e.name === "AbortError" && fetchCtl && fetchCtl.userAbort) {
        return { interrupted: true }; // user interjected — re-call with their message
      }
      const retryable = e.retryable !== false; // retry everything except hard 4xx
      if (!retryable || attempt === MAX_RETRIES) {
        return { error: e.message, fatal: true };
      }
      stats.retries++;
      setActivity("rate limited — cooling down");
      emit("\n" + C.dim + "  ⟳ " + C.yellow + (e.status === 429 ? "rate limited" : "all models busy") + C.reset +
        C.dim + " — retry " + attempt + "/" + MAX_RETRIES + " in " + (delay / 1000) + "s…" + C.reset);
      await new Promise((r) => {
        const t = setTimeout(() => { retryWake = null; r(); }, delay);
        retryWake = () => { clearTimeout(t); retryWake = null; r(); };
      });
      delay = Math.min(delay * 1.8, 45000);
      setActivity("thinking");
    }
  }
}

function argDisplay(name, a) {
  a = a || {};
  switch (name) {
    case "run_command": return String(a.command || "");
    case "read_file": case "write_file": case "edit_file": return shortPath(resolvePath(a.path || ""));
    case "list_dir": return shortPath(resolvePath(a.path || "."));
    case "search": return JSON.stringify(a.pattern || "");
    case "cd": return a.path || "~";
    default: return JSON.stringify(a).slice(0, 60);
  }
}

function toolLabel(name, args) {
  const a = args || {};
  const t = argDisplay(name, a);
  switch (name) {
    case "run_command": return "running: " + t.slice(0, 48);
    case "read_file": return "reading " + t;
    case "write_file": return "writing " + t;
    case "edit_file": return "editing " + t;
    case "list_dir": return "listing " + t;
    case "search": return "searching " + t;
    case "cd": return "cd → " + t;
    default: return name;
  }
}

async function agent(messages, t0) {
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    setActivity(round === 0 ? "thinking" : "thinking (round " + (round + 1) + ")");
    const apiStart = Date.now();
    const res = await callAgent(messages);
    stats.apiMs += Date.now() - apiStart;

    if (res && res.interrupted) { setActivity("thinking"); round--; continue; } // user spoke mid-flight — don't burn a round

    if (res.error) {
      return "⚠ " + C.red + "API error: " + res.error + C.reset + "\n" +
        C.dim + "(kept retrying for a while — models may be rate-limited. Try again shortly.)" + C.reset;
    }
    if (res.model) {
      lastModel = res.model;
      try { saveConfig({ ...loadConfig(), lastModel: res.model }); } catch {}
    }

    const reply = res.reply || "";
    const calls = allToolCalls(reply);

    // save memories the model emitted
    const memMatches = reply.match(/<memory>([\s\S]*?)<\/memory>/g);
    if (memMatches) {
      for (const mm of memMatches) {
        const fact = mm.replace(/<\/?memory>/g, "").trim();
        if (fact) remember(fact);
      }
    }

    if (!calls.length) {
      return reply.replace(/<memory>[\s\S]*?<\/memory>/g, "").trim() || "(empty reply)";
    }

    // print any narration text that came with the tool calls (the "plan")
    const narration = stripToolTags(reply);
    if (narration) {
      emit();
      emit(fmt(narration));
    }

    const results = [];
    for (const call of calls) {
      const tool = TOOLS[call.name];
      const argStr = argDisplay(call.name, call.args);
      stats.toolCalls++;
      if (!tool) {
        emit(C.dim + "  ✗ " + call.name + C.reset + C.gray + " unknown tool" + C.reset);
        results.push("[" + call.name + "] unknown tool — available: " + Object.keys(TOOLS).join(", "));
        continue;
      }
      if (agentMode === "plan" && PLAN_BLOCKED.has(call.name)) {
        emit(C.dim + "  ⊘ " + C.yellow + call.name + C.reset + C.gray + " blocked in plan mode" + C.reset);
        results.push("[" + call.name + "] blocked — PLAN MODE is read-only. Investigate and present your plan instead.");
        continue;
      }
      if (needsApproval(call.name)) {
        const ok = await approve(call.name, call.args || {});
        if (!ok) {
          emit(C.dim + "  ✗ " + call.name + " " + argStr + C.gray + " denied" + C.reset);
          results.push("[" + call.name + "] denied by user");
          continue;
        }
      }
      setActivity(toolLabel(call.name, call.args));
      const t1 = Date.now();
      let res2, failed = false;
      try { res2 = await tool(call.args || {}); }
      catch (e) { res2 = { text: "error: " + e.message }; failed = true; }
      const out = typeof res2 === "string" ? res2 : res2.text;
      const stat = (res2 && res2.stat) || { verb: call.name, target: argStr };
      if (String(out).startsWith("error:")) failed = true;
      const secs = ((Date.now() - t1) / 1000).toFixed(1);
      const diffPart = stat.diff ? C.green + " " + stat.diff + C.reset + C.dim : "";
      emit(
        (failed ? C.red + "  ✗ " : C.green + "  ✓ ") + C.reset +
        C.white + stat.verb + C.reset + C.dim + " " + stat.target + C.reset + diffPart +
        C.gray + "  (" + secs + "s)" + C.reset
      );
      results.push("[" + call.name + "]\n" + String(out));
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

// ---------- slash commands ----------
const COMMANDS = [
  { cmd: "/help", desc: "show all commands" },
  { cmd: "/clear", desc: "clear conversation history" },
  { cmd: "/exit", desc: "quit with session summary" },
  { cmd: "/quit", desc: "quit with session summary" },
  { cmd: "/build", desc: "switch to build mode (full tool access)" },
  { cmd: "/plan", desc: "switch to plan mode (read-only)" },
  { cmd: "/mode", desc: "show or set permission mode: /mode bypass" },
  { cmd: "/models", desc: "pick which AI model powers jake" },
  { cmd: "/model", desc: "set model directly: /model auto" },
  { cmd: "/remember", desc: "save a fact: /remember i like tabs" },
  { cmd: "/forget", desc: "clear saved memory" },
  { cmd: "/memory", desc: "show what jake remembers" },
  { cmd: "/cwd", desc: "show working directory" },
  { cmd: "/cd", desc: "change directory: /cd ~/projects" },
  { cmd: "/stats", desc: "session stats" },
  { cmd: "/compact", desc: "trim history to save context" },
  { cmd: "/context", desc: "show project context files jake sees" },
  { cmd: "/version", desc: "version info" },
  { cmd: "/theme", desc: "cycle color theme (or /theme synth)" },
];

// ---------- model info (for the picker's detail view) ----------
function modelInfo(id) {
  const s = id || "";
  const T = (strength, best, pros, cons) => ({ strength, best, pros, cons });
  if (!id) return T(0, "whatever coding model is healthiest right now — zero config",
    ["always picks a working model — resilient to rate limits", "no setup, just works"],
    ["the model can change between replies", "no control over which brain answers"]);
  if (s.includes("llama-3.3-70b")) return T(9, "all-purpose coding help, explanations, big tasks",
    ["excellent general reasoning and instruction following", "fast fp8 quant — quick replies for its size", "reliable tool use"],
    ["can be slower than the small models", "may hallucinate on niche topics"]);
  if (s.includes("gpt-oss-120b")) return T(9, "hard problems, tricky debugging, deep reasoning",
    ["massive reasoning capability", "strong at complex multi-step tasks", "great at code review and analysis"],
    ["slowest model in the pool", "can be verbose", "heavier on rate limits"]);
  if (s.includes("llama-4-scout")) return T(8, "fast capable all-rounder, vision-capable",
    ["efficient mixture-of-experts — fast for its ability", "strong general reasoning", "handles long context well"],
    ["newer architecture — occasional quirky outputs", "not the strongest pure coder"]);
  if (s.includes("qwen2.5-coder")) return T(8, "writing and fixing code",
    ["excellent code generation and completion", "strong across many languages", "good at refactors and bug fixes"],
    ["weaker at general chat and explanations", "smaller world knowledge"]);
  if (s.includes("gemma-3-12b")) return T(6, "quick everyday questions",
    ["fast and lightweight", "decent instruction following", "cheap on rate limits"],
    ["mid-tier quality on hard tasks", "smaller knowledge base"]);
  if (s.includes("mistral-small")) return T(7, "balanced speed and quality",
    ["good all-rounder", "fast responses", "solid instruction following"],
    ["not specialized — nothing it excels at", "mid-tier reasoning"]);
  if (s.includes("llama-3.1-8b")) return T(5, "super fast simple tasks",
    ["fastest model in the pool", "very cheap on rate limits"],
    ["weakest quality — expect mistakes on hard tasks", "struggles with complex instructions"]);
  if (s.includes("gpt-oss-20b")) return T(6, "efficient reasoning on a budget",
    ["compact but capable reasoning", "fast for its class"],
    ["noticeably weaker than the 120b sibling", "occasional reasoning slips"]);
  return T(5, "general use", ["free Workers AI model"], ["less tested than the main models"]);
}

function detailRows(id) {
  const info = modelInfo(id);
  const name = id || "auto — adaptive fallback";
  const r = [];
  r.push("  " + C.bold + C.white + name + C.reset);
  if (info.strength > 0) {
    r.push("  " + C.dim + "strength " + C.reset +
      C.green + "█".repeat(info.strength) + C.dim + "░".repeat(10 - info.strength) + C.reset +
      C.dim + "  " + info.strength + "/10" + C.reset);
  }
  r.push("");
  r.push("  " + C.green + C.bold + "pros" + C.reset);
  for (const p of info.pros) for (const l of wrapDetail("▸ " + p, W - 12)) r.push(C.dim + "  " + l + C.reset);
  r.push("");
  r.push("  " + C.yellow + C.bold + "cons" + C.reset);
  for (const p of info.cons) for (const l of wrapDetail("▸ " + p, W - 12)) r.push(C.dim + "  " + l + C.reset);
  r.push("");
  r.push("  " + C.dim + "best for: " + C.white + info.best + C.reset);
  r.push("");
  r.push("  " + C.dim + "enter = select this model · esc/q/b = back to list" + C.reset);
  return r;
}

async function modelPicker() {
  let models = [];
  try {
    const r = await fetch(MODELS_URL, { signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    models = (j.models || []).filter(isCodingModel);
  } catch {}
  if (!models.length) models = CODING_MODELS; // older worker — use the local roster
  const labels = ["auto (adaptive fallback)", ...models]; // exact model ids
  const full = [null, ...models];
  return new Promise((resolve) => {
    if (!isTTY()) { resolve(null); return; }
    let sel = 0, view = "list"; // list | detail
    const rows = () => {
      if (view === "detail") return detailRows(full[sel]);
      const r = ["  " + C.bold + C.white + "Select model" + C.reset + C.dim + "   — f for details" + C.reset, ""];
      labels.forEach((label, i) => {
        const active = i === sel;
        const ptr = active ? C.cyan + "●" + C.reset : C.dim + " " + C.reset;
        const cur = (full[i] === selectedModel || (full[i] === null && !selectedModel)) ? C.green + " ← current" + C.reset : "";
        const id = full[i];
        const tag = id ? C.dim + "  [" + modelInfo(id).strength + "/10]" + C.reset : "";
        r.push("  " + ptr + " " + (active ? C.white + C.bold : C.gray) + label + C.reset + tag + cur);
      });
      r.push("");
      r.push("  " + C.dim + "↑↓/jk move · enter select · f details · esc cancel" + C.reset);
      return r;
    };
    let lastLines = null, first = true;
    const draw = () => {
      const txt = box(TOP, BOT, rows());
      const ls = txt.split("\n");
      const h = lastLines ? occupiedRows(lastLines) : 0;
      if (h) {
        process.stdout.write("\x1b[" + h + "A");
        for (let i = 0; i < h; i++) process.stdout.write("\x1b[2K\n");
        process.stdout.write("\x1b[" + h + "A");
      }
      process.stdout.write((first ? "\n" : "") + txt + "\n");
      first = false;
      lastLines = ls;
    };
    process.stdout.write(C.hide);
    process.stdin.setRawMode(true);
    queueSuspended = true;
    suspendDock();
    const prevHook = resizeHook;
    resizeHook = draw;
    draw();
    const finish = (idx) => {
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode(false);
      resizeHook = prevHook || null;
      if (dock) process.stdin.setRawMode(true);
      queueSuspended = false;
      process.stdout.write(C.show);
      draw();
      resumeDock();
      if (idx >= 0) {
        selectedModel = full[idx];
        saveConfig({ ...loadConfig(), model: selectedModel });
        console.log(C.dim + "  model → " + C.cyan + (selectedModel || "auto") + C.reset);
      }
      resolve(idx >= 0 ? selectedModel : undefined);
    };
    const onData = (chunk) => {
      for (const s of tokenize(chunk.toString())) {
        if (view === "detail") {
          if (s === "\x1b" || s === "\r" || s === "\n") {
            if (s === "\x1b") { view = "list"; draw(); }
            else return finish(sel); // enter in details = select this model
          } else if (s === "q" || s === "b" || s === "\x7f" || s === "\x08") { view = "list"; draw(); }
          continue;
        }
        if (s === "\x1b") return finish(-1);
        if (s.includes("\x1b[B") || s === "j") sel = (sel + 1) % labels.length;
        else if (s.includes("\x1b[A") || s === "k") sel = (sel + labels.length - 1) % labels.length;
        else if (s === "\r" || s === "\n") return finish(sel);
        else if (s === "f" || s === "d") { view = "detail"; draw(); continue; }
        else continue;
        draw();
      }
    };
    process.stdin.on("data", onData);
  });
}

function showHelp() {
  console.log();
  const rows = COMMANDS.map((c) =>
    "  " + C.cyan + c.cmd.padEnd(12) + C.reset + C.dim + c.desc + C.reset
  );
  console.log(box(TOP, BOT, [
    "  " + C.bold + C.white + "jake commands" + C.reset,
    "",
    ...rows,
    "",
    "  " + C.dim + "type / then keep typing to filter · tab completes · ↑↓ to navigate" + C.reset,
  ]));
  console.log();
}

// levenshtein distance for fuzzy command matching
function editDist(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
function closestCommand(cmd) {
  let best = null, bestD = 99;
  for (const c of COMMANDS) {
    const d = editDist(cmd, c.cmd);
    if (d < bestD) { bestD = d; best = c.cmd; }
  }
  return bestD <= 2 ? best : null;
}

async function handleCommand(input, history) {
  const [cmd, ...rest] = input.split(/\s+/);
  const arg = rest.join(" ");
  const lower = cmd.toLowerCase();
  switch (lower) {
    case "/help": showHelp(); return true;
    case "/clear":
      history.length = 0;
      mode = AUTO_YES ? "bypass" : "default"; // new chat = fresh permissions
      agentMode = "build";
      console.log(C.dim + "  new chat — history cleared, permissions reset to default" + C.reset);
      return true;
    case "/exit": case "/quit": case "/q":
      return !(await confirmQuit()); // false = quit, true = stay
    case "/build": agentMode = "build"; console.log(C.dim + "  mode → " + C.green + "build" + C.reset + C.dim + " (full tool access)" + C.reset); return true;
    case "/plan": agentMode = "plan"; console.log(C.dim + "  mode → " + C.yellow + "plan" + C.reset + C.dim + " (read-only — jake investigates and plans)" + C.reset); return true;
    case "/mode":
      if (arg === "bypass" || arg === "default") {
        mode = arg;
        console.log(C.dim + "  permissions → " + C.yellow + mode + C.reset);
      } else {
        console.log(C.dim + "  permission mode: " + C.yellow + mode + C.reset + C.dim + " — /mode bypass or /mode default" + C.reset);
      }
      return true;
    case "/models": await modelPicker(); return true;
    case "/model":
      if (!arg) { await modelPicker(); return true; }
      if (arg === "auto") selectedModel = null;
      else if (!isCodingModel(arg)) {
        console.log(C.red + "  not a coding model: " + arg + C.reset + C.dim +
          " — pick one of: " + CODING_MODELS.join(", ") + " (or /models)" + C.reset);
        return true;
      }
      else selectedModel = arg;
      saveConfig({ ...loadConfig(), model: selectedModel });
      console.log(C.dim + "  model → " + C.cyan + (selectedModel || "auto") + C.reset);
      return true;
    case "/remember":
      if (arg && remember(arg)) console.log(C.green + "  ✓ remembered: " + C.reset + arg);
      else console.log(C.dim + "  (nothing new to remember)" + C.reset);
      return true;
    case "/forget":
      try { fs.writeFileSync(MEMORY_FILE, ""); console.log(C.dim + "  memory cleared" + C.reset); } catch {}
      return true;
    case "/memory": {
      const m = memoryText();
      console.log(m ? "\n" + C.dim + m + C.reset + "\n" : C.dim + "  (nothing remembered yet — jake saves facts automatically)" + C.reset);
      return true;
    }
    case "/cwd": console.log(C.dim + "  " + cwd + C.reset); return true;
    case "/cd": {
      const target = arg || os.homedir();
      try {
        const full = path.resolve(cwd, target.replace(/^~/, os.homedir()));
        if (!fs.statSync(full).isDirectory()) throw new Error("not a directory");
        cwd = full; process.chdir(full);
        console.log(C.dim + "  cwd → " + cwd + C.reset);
      } catch (e) { console.log(C.red + "  " + e.message + C.reset); }
      return true;
    }
    case "/stats": {
      const mins = ((Date.now() - stats.startedAt) / 60000).toFixed(1);
      console.log(C.dim + "  api calls: " + stats.apiCalls + " · retries: " + stats.retries +
        " · tool calls: " + stats.toolCalls + " · api time: " + (stats.apiMs / 1000).toFixed(1) +
        "s · wall: " + mins + "m · model: " + (lastModel || selectedModel || "auto") + C.reset);
      return true;
    }
    case "/compact": {
      // keep system-ish context: drop oldest pairs, keep last 20 messages
      while (history.length > 20) history.splice(0, 2);
      console.log(C.dim + "  history compacted to " + history.length + " messages" + C.reset);
      return true;
    }
    case "/context": {
      const p = projectContext();
      console.log(p ? "\n" + C.dim + p.slice(0, 3000) + C.reset + "\n" : C.dim + "  (no JAKE.md / AGENTS.md / CLAUDE.md / README.md in cwd)" + C.reset);
      return true;
    }
    case "/version": console.log(C.dim + "  jake v" + VERSION + " · backend jake-ai-bubble worker" + C.reset); return true;
    case "/theme": {
      let next;
      if (arg && THEMES[arg]) next = arg;
      else {
        const i = THEME_NAMES.indexOf(themeName);
        next = THEME_NAMES[(i + 1) % THEME_NAMES.length];
      }
      setTheme(next);
      saveConfig({ ...loadConfig(), theme: next });
      console.log("\n" + C.dim + "  theme → " + C.cyan + next + C.reset + C.dim + "  (themes: " + THEME_NAMES.join(", ") + ")" + C.reset + "\n");
      return true;
    }
    default: {
      // typo tolerance: suggest the closest command
      const sug = closestCommand(lower);
      console.log(C.red + "  unknown command: " + cmd + C.reset +
        (sug ? C.dim + " — did you mean " + C.cyan + sug + C.reset + "?" : C.dim + " — try /help" + C.reset));
      return true;
    }
  }
}

// ---------- bottom editor: shared input box (prompt + work dock) ----------
const inputHistory = [];
let pendingInput = ""; // text preserved when jake finishes working

function statusLine() {
  const budget = W - 2;
  const tail = () => C.yellow + agentMode + C.reset + C.dim + "/" + mode + C.reset +
    C.dim + " · v" + VERSION + C.reset;
  const withModel = (m) => (m ? C.cyan + m + C.reset + C.dim + " · " : "") + tail();
  // exact model id first, compact name if tight, drop it only on tiny screens
  let m = lastModel || selectedModel || null;
  let right = withModel(m), rv = visLen(right);
  if (rv + 8 > budget && m) { m = shortModel(m); right = withModel(m); rv = visLen(right); }
  if (rv + 6 > budget) { right = tail(); rv = visLen(right); }
  // cwd gives way first — the model stays visible
  const avail = Math.max(4, budget - rv - 1);
  let left = shortPath(cwd);
  if ([...left].length > avail) left = "…" + [...left].slice(-(avail - 1)).join("");
  const pad = Math.max(1, budget - [...left].length - rv);
  return C.dim + left + " ".repeat(pad) + right + C.reset;
}

function wrapInput(text, width) {
  const rows = [];
  const n = text.length;
  let start = 0;
  while (start < n) {
    if (n - start <= width) { rows.push({ text: text.slice(start), start }); break; }
    let end = start + width;
    const sp = text.lastIndexOf(" ", end);
    if (sp > start) { rows.push({ text: text.slice(start, sp), start }); start = sp + 1; }
    else { rows.push({ text: text.slice(start, end), start }); start = end; }
  }
  if (!rows.length) rows.push({ text: "", start: 0 });
  return rows;
}

// ---------- shared editor state helpers ----------
function popupItemsFor(buf) {
  if (!buf.startsWith("/") || buf.includes(" ")) return [];
  const token = buf.split(/\s+/)[0];
  return COMMANDS.filter((c) => c.cmd.startsWith(token));
}

// renders the / popup + bordered input box (no status line) for editor state st
function boxLines(st) {
  const items = popupItemsFor(st.buf);
  if (items.length) st.selIdx = Math.min(st.selIdx, items.length - 1);
  const rows = wrapInput(st.buf, IN_CW);
  let curRow = 0, curCol = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rowEnd = i + 1 < rows.length ? rows[i + 1].start : st.buf.length + 1;
    if (st.pos < rowEnd || i === rows.length - 1) {
      curRow = i;
      curCol = Math.max(0, Math.min(st.pos - r.start, r.text.length));
      break;
    }
  }
  const lines = [];
  if (items.length) {
    lines.push(C.dim + "  commands" + C.reset);
    items.slice(0, 9).forEach((it, i) => {
      const active = i === st.selIdx;
      lines.push("  " + (active ? C.cyan + "❯" + C.reset : C.dim + " " + C.reset) +
        (active ? C.white + C.bold : C.gray) + it.cmd.padEnd(12) + C.reset + C.dim + it.desc + C.reset);
    });
    lines.push("");
  }
  lines.push(C.dim + TOP + C.reset);
  rows.forEach((r, ri) => {
    let styled;
    const vis = [...r.text].length;
    if (ri === curRow) {
      // block cursor overlays the char at the edit position (or ▏ at EOL)
      const raw = r.text[curCol];
      const cur = raw === undefined || raw === " " ? "▏" : raw;
      styled = C.white + r.text.slice(0, curCol) + C.reset +
        C.cyan + C.bold + cur + C.reset +
        C.white + r.text.slice(curCol + (raw === undefined ? 0 : 1)) + C.reset;
    } else {
      styled = C.white + r.text + C.reset;
    }
    lines.push(C.dim + "│" + C.reset + " " + styled +
      " ".repeat(Math.max(0, IN_CW - vis)) + " " + C.dim + "│" + C.reset);
  });
  lines.push(C.dim + BOT + C.reset);
  return lines;
}

function tokenize(s) {
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b") {
      const m = s.slice(i).match(/^\x1b(?:\[[0-9;]*[A-Za-z~]|.)/);
      if (m) { tokens.push(m[0]); i += m[0].length; continue; }
      tokens.push("\x1b"); i++; continue;
    }
    const ch = s[i];
    if (ch === "\r" || ch === "\n" || ch === "\t" || ch === "\x7f" || ch === "\b" || ch === "\x03" || ch === "\x04" ||
        ch === "\x01" || ch === "\x05" || ch === "\x0b" || ch === "\x15" || ch === "\x17") {
      tokens.push(ch); i++; continue;
    }
    let j = i;
    while (j < s.length && !/[\x00-\x1f\x7f]/.test(s[j]) && s[j] !== "\x1b") j++;
    tokens.push(s.slice(i, j)); i = j;
  }
  return tokens;
}

// Shared key handler for the input box. cbs: { submit(buf), cancel(), change() }.
// Only submit/cancel can end input — no control key can ever quit jake.
function editorKey(st, s, cbs) {
  const items = popupItemsFor(st.buf);
  const popupOpen = items.length > 0;
  const chg = () => { st.selIdx = 0; cbs.change(); };

  if (s === "\x1b[A") { // up
    if (popupOpen) { st.selIdx = (st.selIdx + items.length - 1) % items.length; cbs.change(); }
    else if (st.histIdx < inputHistory.length - 1) {
      st.histIdx++;
      st.buf = inputHistory[inputHistory.length - 1 - st.histIdx] || "";
      st.pos = st.buf.length; st.selIdx = 0; cbs.change();
    } else cbs.change();
    return;
  }
  if (s === "\x1b[B") { // down
    if (popupOpen) { st.selIdx = (st.selIdx + 1) % items.length; cbs.change(); }
    else if (st.histIdx > 0) {
      st.histIdx--;
      st.buf = inputHistory[inputHistory.length - 1 - st.histIdx] || "";
      st.pos = st.buf.length; st.selIdx = 0; cbs.change();
    } else if (st.histIdx === 0) { st.histIdx = -1; st.buf = ""; st.pos = 0; st.selIdx = 0; cbs.change(); }
    else cbs.change();
    return;
  }
  if (s === "\x1b[C") { st.pos = Math.min(st.buf.length, st.pos + 1); cbs.change(); return; }
  if (s === "\x1b[D") { st.pos = Math.max(0, st.pos - 1); cbs.change(); return; }
  if (s === "\x1b[H" || s === "\x1b[1~" || s === "\x1b[7~") { st.pos = 0; cbs.change(); return; }
  if (s === "\x1b[F" || s === "\x1b[4~" || s === "\x1b[8~") { st.pos = st.buf.length; cbs.change(); return; }
  if (s === "\x1b") { st.selIdx = 0; cbs.change(); return; }

  if (s === "\t") {
    if (popupOpen) {
      st.buf = items[st.selIdx].cmd + " ";
      st.pos = st.buf.length;
    }
    cbs.change(); return;
  }
  if (s === "\r" || s === "\n") { st.histIdx = -1; cbs.submit(st.buf); return; }
  if (s === "\x7f" || s === "\b") {
    if (st.pos > 0) { st.buf = st.buf.slice(0, st.pos - 1) + st.buf.slice(st.pos); st.pos--; }
    chg(); return;
  }
  if (s === "\x03") { cbs.cancel(); return; }                       // ctrl+C: clear line
  if (s === "\x04") {                                                // ctrl+D: delete fwd char — never quits
    if (st.pos < st.buf.length) st.buf = st.buf.slice(0, st.pos) + st.buf.slice(st.pos + 1);
    chg(); return;
  }
  if (s === "\x15") { st.buf = ""; st.pos = 0; chg(); return; }      // ctrl+U: kill line
  if (s === "\x0b") { st.buf = st.buf.slice(0, st.pos); chg(); return; } // ctrl+K: kill to end
  if (s === "\x01") { st.pos = 0; cbs.change(); return; }            // ctrl+A: home
  if (s === "\x05") { st.pos = st.buf.length; cbs.change(); return; } // ctrl+E: end
  if (s === "\x17") {                                                // ctrl+W: delete word back
    const before = st.buf.slice(0, st.pos);
    const m = before.match(/\S+\s*$/);
    if (m) { st.buf = before.slice(0, before.length - m[0].length) + st.buf.slice(st.pos); st.pos -= m[0].length; }
    chg(); return;
  }
  if (s && !/^[\x00-\x1f\x7f]/.test(s)) {
    st.buf = st.buf.slice(0, st.pos) + s + st.buf.slice(st.pos);
    st.pos += s.length;
    chg();
  }
}

// bracketed paste: insert text literally — newlines become spaces, nothing submits
function insertLiteral(st, text) {
  const clean = text.replace(/\r\n?|\n/g, " ").replace(/\t/g, " ").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  if (!clean) return;
  st.buf = st.buf.slice(0, st.pos) + clean + st.buf.slice(st.pos);
  st.pos += clean.length;
  st.selIdx = 0;
}

// shared stdin handler for the input box — understands bracketed paste
// (\x1b[200~ … \x1b[201~), which may span multiple chunks
function editorOnData(st, chunk, cbs) {
  let s = chunk.toString();
  if (st.esc) { s = st.esc + s; st.esc = ""; }
  if (/\x1b\[[0-9;?]*$/.test(s) || s === "\x1b") { st.esc = s; return; }
  const segs = [];
  let cur = "", i = 0;
  if (st.pasting) {
    const end = s.indexOf("\x1b[201~");
    if (end === -1) { insertLiteral(st, s); cbs.change(); return; }
    segs.push({ t: "p", x: s.slice(0, end) });
    st.pasting = false;
    i = end + 6;
  }
  for (; i < s.length; i++) {
    if (s.startsWith("\x1b[200~", i)) {
      const end = s.indexOf("\x1b[201~", i + 6);
      if (end === -1) {
        if (cur) { segs.push({ t: "k", x: cur }); cur = ""; }
        segs.push({ t: "p", x: s.slice(i + 6) });
        st.pasting = true;
        break;
      }
      if (cur) { segs.push({ t: "k", x: cur }); cur = ""; }
      segs.push({ t: "p", x: s.slice(i + 6, end) });
      i = end + 5;
    } else cur += s[i];
  }
  if (cur) segs.push({ t: "k", x: cur });
  for (const g of segs) {
    if (g.t === "p") insertLiteral(st, g.x);
    else for (const tok of tokenize(g.x)) editorKey(st, tok, cbs);
  }
  cbs.change();
}

// ---------- work dock: live loader + typeable input box while jake works ----------
// Enter queues the message for after the current task; unsubmitted text is
// preserved and handed back to the prompt when the work finishes.
let dock = null; // { st, frame, lines, interval, onData, suspended, prevHook }

function clearDockArea(d) {
  if (!d.lines) return;
  const n = occupiedRows(d.lines);
  process.stdout.write("\x1b[" + n + "A");
  for (let i = 0; i < n; i++) process.stdout.write("\x1b[2K\n");
  process.stdout.write("\x1b[" + n + "A");
  d.lines = null;
}

function paint(d, advance) {
  if (!dock || d.suspended || !isTTY()) return;
  if (advance) d.frame++;
  const lines = drawLoader(d.frame);
  lines.push(...boxLines(d.st));
  lines.push(statusLine());
  if (d.lines) {
    const n = occupiedRows(d.lines);
    process.stdout.write("\x1b[" + n + "A");
    for (let i = 0; i < n; i++) process.stdout.write("\x1b[2K\n");
    process.stdout.write("\x1b[" + n + "A");
  }
  process.stdout.write(lines.join("\n") + "\n");
  d.lines = lines;
}

function startDock() {
  if (!isTTY() || dock) return;
  const d = {
    st: { buf: "", pos: 0, histIdx: -1, selIdx: 0, esc: "" },
    frame: 0, lines: null, suspended: false,
    prevHook: resizeHook,
  };
  dock = d;
  process.stdout.write(C.hide + "\x1b[?2004h"); // bracketed paste on
  process.stdin.setRawMode(true);
  resizeHook = () => paint(d, false);
  d.onData = (chunk) => {
    if (d.suspended || queueSuspended) return;
    editorOnData(d.st, chunk, {
      submit: (v) => {
        const t = v.trim();
        d.st.buf = ""; d.st.pos = 0; d.st.histIdx = -1; d.st.selIdx = 0;
        if (/^\/(exit|quit|q)(\s|$)/i.test(t)) {
          // quit works mid-task too — same confirm, then out
          confirmQuit().then((yes) => {
            if (yes) { stopDock(); summary(); process.exit(0); }
            else paint(d, false);
          });
          return;
        }
        if (t) {
          inputHistory.push(t);
          if (interruptAgent(t)) emit(C.dim + "  ✎ you: " + t + C.reset);
          else inputQueue.push(t);
        }
        paint(d, false);
      },
      cancel: () => { d.st.buf = ""; d.st.pos = 0; d.st.selIdx = 0; paint(d, false); },
      change: () => paint(d, false),
    });
  };
  process.stdin.on("data", d.onData);
  d.interval = setInterval(() => paint(d, true), 140);
  paint(d, true);
}

function stopDock() {
  const d = dock;
  dock = null;
  if (!d) return "";
  clearInterval(d.interval);
  process.stdin.removeListener("data", d.onData);
  process.stdin.setRawMode(false);
  process.stdout.write(C.show + "\x1b[?2004l"); // bracketed paste off
  resizeHook = d.prevHook || null;
  clearDockArea(d);
  return d.st.buf; // unsubmitted text → preserved for the next prompt
}

// dialogs lift the dock while they're open, then put it back
function suspendDock() {
  const d = dock;
  if (!d || d.suspended) return;
  d.suspended = true;
  clearDockArea(d);
}
function resumeDock() {
  const d = dock;
  if (!d || !d.suspended) return;
  d.suspended = false;
  paint(d, false);
}

// print a line above the dock (used for all output while jake works)
function emit(...args) {
  const d = dock;
  if (!d || d.suspended || !isTTY()) { console.log(...args); return; }
  d.suspended = true;
  clearDockArea(d);
  console.log(...args);
  d.suspended = false;
  paint(d, false);
}

function askLine() {
  // serve queued messages typed while jake was working
  if (inputQueue.length) {
    const t = inputQueue.shift();
    console.log(C.green + C.bold + "❭ " + C.reset + t);
    return Promise.resolve(t);
  }
  if (!isTTY()) {
    return new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question(C.green + C.bold + "❭ " + C.reset, (ans) => { rl.close(); resolve(ans); });
    });
  }
  return new Promise((resolve) => {
    const st = { buf: pendingInput, pos: pendingInput.length, histIdx: -1, selIdx: 0, esc: "" };
    pendingInput = "";
    let lastLines = null, finished = false;

    const render = () => {
      const lines = boxLines(st);
      lines.push(statusLine());
      return lines;
    };
    const draw = () => {
      const lines = render();
      const n = lastLines ? occupiedRows(lastLines) : 0;
      if (n) {
        process.stdout.write("\x1b[" + n + "A");
        for (let i = 0; i < n; i++) process.stdout.write("\x1b[2K\n");
        process.stdout.write("\x1b[" + n + "A");
      }
      process.stdout.write(lines.join("\n") + "\n");
      lastLines = lines;
    };
    const cleanup = () => {
      if (lastLines) {
        const n = occupiedRows(lastLines);
        process.stdout.write("\x1b[" + n + "A");
        for (let i = 0; i < n; i++) process.stdout.write("\x1b[2K\n");
        process.stdout.write("\x1b[" + n + "A");
        lastLines = null;
      }
      process.stdout.write("\r");
    };

    process.stdout.write(C.hide + "\x1b[?2004h"); // bracketed paste on
    process.stdin.setRawMode(true);
    const prevHook = resizeHook;
    resizeHook = draw;
    draw();

    const finish = (val) => {
      if (finished) return;
      finished = true;
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode(false);
      resizeHook = prevHook || null;
      process.stdout.write(C.show + "\x1b[?2004l");
      cleanup();
      if (val.trim()) inputHistory.push(val);
      console.log(C.green + C.bold + "❭ " + C.reset + val);
      resolve(val);
    };

    const onData = (chunk) => {
      editorOnData(st, chunk, { submit: finish, cancel: () => finish(""), change: draw });
    };
    process.stdin.on("data", onData);
  });
}

// ---------- IO / main loop ----------
async function runTurn(messages, input) {
  messages.push({ role: "user", content: input });
  const t0 = Date.now();
  const tc0 = stats.toolCalls;
  startDock();
  liveMessages = messages;
  let reply;
  try { reply = await agent(messages, t0); }
  finally { liveMessages = null; pendingInput = stopDock(); }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const didWork = stats.toolCalls > tc0;
  console.log();
  console.log(C.gray + "  ❯ jake" + C.reset + C.dim + " · " + secs + "s · " + (lastModel || selectedModel || "auto") +
    (didWork ? C.green + " · done" + C.reset : "") + C.reset);
  console.log(fmt(reply));
  console.log();
  statusBar();
  return reply;
}

function summary() {
  const mins = ((Date.now() - stats.startedAt) / 60000).toFixed(1);
  const rows = [
    "  " + C.bold + C.white + "Session Summary" + C.reset,
    "",
    "  Tool calls:   " + stats.toolCalls,
    "  API calls:    " + stats.apiCalls + C.dim + " (" + stats.retries + " retries)" + C.reset,
    "  API time:     " + (stats.apiMs / 1000).toFixed(1) + "s",
    "  Wall time:    " + mins + "m",
    "  Model:        " + C.cyan + (lastModel || selectedModel || "auto") + C.reset,
    "  Mode:         " + C.yellow + agentMode + C.reset + C.dim + "/" + mode + C.reset,
    "",
    "  " + C.dim + "to resume later just run: jake" + C.reset,
  ];
  console.log();
  console.log(box(TOP, BOT, rows));
  console.log();
}

async function oneShot(input) {
  banner();
  const messages = [];
  const reply = await runTurn(messages, input);
  process.exit(reply.includes("API error") ? 1 : 0);
}

async function repl() {
  banner();
  const history = [];
  for (;;) {
    const line = await askLine();
    const input = line.trim();
    if (!input) continue;
    if (input.startsWith("/")) {
      let cont = true;
      try { cont = await handleCommand(input, history); }
      catch (e) { console.log(C.red + "command error: " + e.message + C.reset); }
      if (!cont) { summary(); break; }
      continue;
    }
    try { await runTurn(history, input); }
    catch (e) { console.log(C.red + "error: " + e.message + C.reset); }
  }
  process.stdin.pause();
}

const args = process.argv.slice(2).filter((a) => a !== "--yes");
const oneShotInput = args.join(" ").trim();

if (oneShotInput) {
  oneShot(oneShotInput).catch((e) => { console.error(e); process.exit(1); });
} else {
  repl().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
}
