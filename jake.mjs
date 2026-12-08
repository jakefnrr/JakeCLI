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
const VERSION = "2.0.0";
const W = Math.min(process.stdout.columns || 80, 78);

let cwd = process.cwd();
const AUTO_YES = process.argv.includes("--yes") || process.env.JAKE_YES === "1";
const MAX_TOOL_ROUNDS = 25;
const MAX_RETRIES = 10;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".wrangler", "__pycache__", ".cache"]);

// permission mode: "default" asks, "bypass" auto-approves everything
// agent mode: "build" (full access) or "plan" (read-only investigation)
let mode = AUTO_YES ? "bypass" : "default";
let agentMode = "build";
let selectedModel = null; // null = auto fallback chain
let lastModel = null;
// type-ahead queue: messages typed while jake is working get answered next
const inputQueue = [];
let queueSuspended = false; // true while a dialog owns stdin
let queueOnData = null;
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
const TOP = "╭" + "─".repeat(W - 2) + "╮";
const BOT = "╰" + "─".repeat(W - 2) + "╯";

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
if (savedCfg.model) selectedModel = savedCfg.model;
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

// ---------- markdown-lite renderer ----------
function fmtInline(s) {
  return s
    .replace(/\*\*([^*]+)\*\*/g, C.bold + "$1" + C.reset)
    .replace(/`([^`\n]+)`/g, C.cyan + C.bold + "$1" + C.reset)
    .replace(/^#{1,6}\s+(.+)$/gm, (_, t) => "\n" + C.bold + C.green + t + C.reset + "\n")
    .replace(/^\s*[-*]\s+/gm, C.green + "▸" + C.reset + " ")
    .replace(/^\s*>\s?/gm, C.gray + "│ " + C.reset);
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
      const w = Math.min(W - 8, Math.max(24, ...lines.map((l) => l.length)) + 2);
      const bar = "─".repeat(Math.max(4, w - (lang ? lang.length + 5 : 4)));
      out += "\n" + C.dim + "  ╭─ " + (lang ? C.cyan + lang + C.dim + " " : "") + bar + "╮" + C.reset + "\n";
      for (const l of lines) {
        out += C.dim + "  │" + C.reset + " " + C.white + l + " ".repeat(Math.max(0, w - 1 - l.length)) + C.dim + "│" + C.reset + "\n";
      }
      out += C.dim + "  ╰" + "─".repeat(w) + "╯" + C.reset + "\n";
    } else {
      out += fmtInline(part) + "\n";
    }
  }
  return out.replace(/\n{3,}/g, "\n\n");
}

// ---------- loader: spinning image (or text fallback) ----------
// Put an image at ~/.jake/cat.png (or .jpg/.gif/.webp) — or set JAKE_IMAGE —
// and jake renders it as a spinning truecolor image while it works.
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⦠", "⦧", "⦇", "⦏"];
let activity = "thinking";
let loaderId = null;
let loaderLines = 0;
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
  const s = ((Date.now() - stats.startedAt) / 1000).toFixed(0);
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

function startLoader() {
  stopLoader();
  let frame = 0;
  loaderLines = 0;
  const tick = () => {
    const lines = drawLoader(frame++);
    if (loaderLines) process.stdout.write("\x1b[" + loaderLines + "A");
    for (let i = 0; i < loaderLines; i++) process.stdout.write("\x1b[2K\n");
    if (loaderLines) process.stdout.write("\x1b[" + loaderLines + "A");
    process.stdout.write(lines.join("\n") + "\n");
    loaderLines = lines.length;
  };
  tick();
  loaderId = setInterval(tick, 140);
}
function stopLoader() {
  if (loaderId) { clearInterval(loaderId); loaderId = null; }
  if (loaderLines) {
    process.stdout.write("\x1b[" + loaderLines + "A");
    for (let i = 0; i < loaderLines; i++) process.stdout.write("\x1b[2K\n");
    process.stdout.write("\x1b[" + loaderLines + "A");
    loaderLines = 0;
  }
}

// ---------- type-ahead queue (type while jake works) ----------
function startQueueReader() {
  if (queueOnData || !isTTY()) return;
  process.stdin.setRawMode(true);
  queueOnData = (chunk) => {
    if (queueSuspended) return;
    const clean = chunk.toString()
      .replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, "")
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    for (const part of clean.split(/\r|\n/)) {
      const t = part.trim();
      if (t) inputQueue.push(t);
    }
  };
  process.stdin.on("data", queueOnData);
}
function stopQueueReader() {
  if (queueOnData) {
    process.stdin.removeListener("data", queueOnData);
    queueOnData = null;
    process.stdin.setRawMode(false);
  }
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
    const H = permBoxRows(0, null, title, detail).length + 2;
    let drawn = false, first = true;

    const draw = (finalIdx) => {
      if (drawn) {
        process.stdout.write("\x1b[" + H + "A");
        for (let i = 0; i < H; i++) process.stdout.write("\x1b[2K\n");
        process.stdout.write("\x1b[" + H + "A");
      }
      process.stdout.write((first ? "\n" : "") + box(TOP, BOT, permBoxRows(sel, finalIdx, title, detail)) + "\n");
      first = false;
      drawn = true;
    };

    process.stdout.write(C.hide);
    process.stdin.setRawMode(true);
    queueSuspended = true;
    draw();

    const finish = (idx) => {
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode(false);
      if (queueOnData) process.stdin.setRawMode(true); // keep queue reader raw
      queueSuspended = false;
      process.stdout.write(C.show);
      draw(idx);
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
    console.log("\n" + C.yellow + C.bold + "  ⚡ bypass mode on — actions auto-approved" + C.reset + "\n");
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
    const H = rows().length + 2;
    let drawn = false, first = true;
    const draw = () => {
      if (drawn) {
        process.stdout.write("\x1b[" + H + "A");
        for (let i = 0; i < H; i++) process.stdout.write("\x1b[2K\n");
        process.stdout.write("\x1b[" + H + "A");
      }
      process.stdout.write((first ? "\n" : "") + box(TOP, BOT, rows()) + "\n");
      first = false;
      drawn = true;
    };
    process.stdout.write(C.hide);
    process.stdin.setRawMode(true);
    queueSuspended = true;
    draw();
    const finish = (idx) => {
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode(false);
      if (queueOnData) process.stdin.setRawMode(true);
      queueSuspended = false;
      process.stdout.write(C.show);
      draw();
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
    ? `\nPLAN MODE — you are ONLY investigating and planning right now. Use read-only tools (read_file, list_dir, search, cd) freely. Do NOT call run_command, write_file, or edit_file — they are disabled. Your job: explore the code, then produce a clear step-by-step implementation plan the user can approve. End with the plan.`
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
- For simple questions use the FEWEST tool calls possible — often just one.
- Explore before concluding: read relevant files first, never guess at code you haven't seen.
- Chain tools across rounds: gather → act → verify (run builds/tests or re-read your changes).
- Multiple <tool> lines per reply are allowed for independent actions — batch them.
- On tool errors: read the error, adjust, retry differently. Never give up or apologize.
- Keep the user informed: ONE short sentence before a batch of actions describing what you're doing, then a concise summary when done. Don't narrate every call.
- The user types fast and makes LOTS of typos (split words like "th erest", missing letters, wrong words) — ALWAYS infer intent from context and never ask for clarification on obvious cases. If a request is ambiguous even after guessing, make your best guess and say what you assumed.
- Match the user's language. Be concise — this is a terminal. Markdown ok; use code fences for code.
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
      const retryable = e.retryable !== false; // retry everything except hard 4xx
      if (!retryable || attempt === MAX_RETRIES) {
        return { error: e.message, fatal: true };
      }
      stats.retries++;
      activity = "rate limited — cooling down";
      console.log("\n" + C.dim + "  ⟳ " + C.yellow + (e.status === 429 ? "rate limited" : "all models busy") + C.reset +
        C.dim + " — retry " + attempt + "/" + MAX_RETRIES + " in " + (delay / 1000) + "s…" + C.reset);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 1.8, 45000);
      activity = "thinking";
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
    activity = round === 0 ? "thinking" : "thinking (round " + (round + 1) + ")";
    startLoader();
    const apiStart = Date.now();
    const res = await callAgent(messages);
    stopLoader();
    stats.apiMs += Date.now() - apiStart;

    if (res.error) {
      return "⚠ " + C.red + "API error: " + res.error + C.reset + "\n" +
        C.dim + "(kept retrying for a while — models may be rate-limited. Try again shortly.)" + C.reset;
    }
    if (res.model) lastModel = res.model;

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
      console.log();
      console.log(fmt(narration));
    }

    const results = [];
    for (const call of calls) {
      const tool = TOOLS[call.name];
      const argStr = argDisplay(call.name, call.args);
      stats.toolCalls++;
      if (!tool) {
        console.log(C.dim + "  ✗ " + call.name + C.reset + C.gray + " unknown tool" + C.reset);
        results.push("[" + call.name + "] unknown tool — available: " + Object.keys(TOOLS).join(", "));
        continue;
      }
      if (agentMode === "plan" && PLAN_BLOCKED.has(call.name)) {
        console.log(C.dim + "  ⊘ " + C.yellow + call.name + C.reset + C.gray + " blocked in plan mode" + C.reset);
        results.push("[" + call.name + "] blocked — PLAN MODE is read-only. Investigate and present your plan instead.");
        continue;
      }
      if (needsApproval(call.name)) {
        const ok = await approve(call.name, call.args || {});
        if (!ok) {
          console.log(C.dim + "  ✗ " + call.name + " " + argStr + C.gray + " denied" + C.reset);
          results.push("[" + call.name + "] denied by user");
          continue;
        }
      }
      activity = toolLabel(call.name, call.args);
      const t1 = Date.now();
      const pending = "\n" + C.dim + "  ▸ " + C.cyan + activity + C.reset;
      process.stdout.write(pending);
      let spinFrame = 0;
      const spinId = setInterval(() => {
        const s = ((Date.now() - t1) / 1000).toFixed(0);
        process.stdout.write("\r\x1b[2K" + C.dim + "  " + C.yellow + SPIN[spinFrame++ % SPIN.length] + C.reset +
          " " + C.cyan + activity + C.gray + "  · " + s + "s" + C.reset);
      }, 120);
      let res2, failed = false;
      try { res2 = await tool(call.args || {}); }
      catch (e) { res2 = { text: "error: " + e.message }; failed = true; }
      const out = typeof res2 === "string" ? res2 : res2.text;
      const stat = (res2 && res2.stat) || { verb: call.name, target: argStr };
      if (String(out).startsWith("error:")) failed = true;
      clearInterval(spinId);
      const secs = ((Date.now() - t1) / 1000).toFixed(1);
      process.stdout.write("\r\x1b[2K");
      const diffPart = stat.diff ? C.green + " " + stat.diff + C.reset + C.dim : "";
      console.log(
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

async function modelPicker() {
  let models = [];
  try {
    const r = await fetch(MODELS_URL, { signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    models = j.models || [];
  } catch {}
  if (!models.length) models = ["auto"];
  const items = ["auto (fallback chain)", ...models.map(shortModel)];
  const full = [null, ...models];
  return new Promise((resolve) => {
    if (!isTTY()) { resolve(null); return; }
    let sel = 0;
    const rows = () => {
      const r = ["  " + C.bold + C.white + "Select model" + C.reset, ""];
      items.forEach((label, i) => {
        const active = i === sel;
        const ptr = active ? C.cyan + "●" + C.reset : C.dim + " " + C.reset;
        const cur = (full[i] === selectedModel || (full[i] === null && !selectedModel)) ? C.green + " ← current" + C.reset : "";
        r.push("  " + ptr + " " + (active ? C.white + C.bold : C.gray) + label + C.reset + cur);
      });
      r.push("");
      r.push("  " + C.dim + "↑↓ select · enter confirm · esc cancel" + C.reset);
      return r;
    };
    const H = rows().length + 2;
    let drawn = false, first = true;
    const draw = (final) => {
      if (drawn) {
        process.stdout.write("\x1b[" + H + "A");
        for (let i = 0; i < H; i++) process.stdout.write("\x1b[2K\n");
        process.stdout.write("\x1b[" + H + "A");
      }
      process.stdout.write((first ? "\n" : "") + box(TOP, BOT, rows()) + "\n");
      first = false;
      drawn = true;
    };
    process.stdout.write(C.hide);
    process.stdin.setRawMode(true);
    queueSuspended = true;
    draw();
    const finish = (idx) => {
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode(false);
      if (queueOnData) process.stdin.setRawMode(true);
      queueSuspended = false;
      process.stdout.write(C.show);
      if (idx >= 0) {
        selectedModel = full[idx];
        saveConfig({ ...loadConfig(), model: selectedModel });
        console.log(C.dim + "  model → " + C.cyan + (selectedModel || "auto") + C.reset);
      }
      resolve(idx >= 0 ? selectedModel : undefined);
    };
    const onData = (chunk) => {
      const s = chunk.toString();
      if (s === "\x1b") return finish(-1);
      if (s.includes("\x1b[B") || s === "j") sel = (sel + 1) % items.length;
      else if (s.includes("\x1b[A") || s === "k") sel = (sel + items.length - 1) % items.length;
      else if (s === "\r" || s === "\n") return finish(sel);
      else return;
      draw();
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

// ---------- bottom input box (raw mode, history, / autocomplete, multiline wrap) ----------
const inputHistory = [];
const IN_CW = Math.max(20, W - 4); // chars inside the input box

function statusLine() {
  const left = shortPath(cwd);
  const model = lastModel ? shortModel(lastModel) : shortModel(selectedModel);
  const right = (model !== "auto" ? C.cyan + model + C.reset + C.dim + " · " : "") +
    C.yellow + agentMode + C.reset + C.dim + "/" + mode + C.reset + C.dim + " · v" + VERSION + C.reset;
  const pad = Math.max(1, W - 2 - [...left].length - [...right.replace(/\x1b\[[0-9;]*m/g, "")].length);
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
    let buf = "", pos = 0;
    let histIdx = -1;
    let selIdx = 0;
    let drawnLines = 0;
    let esc = "";
    let curRow = 0, curCol = 0;

    const popupItems = () => {
      if (!buf.startsWith("/") || buf.includes(" ")) return [];
      const token = buf.split(/\s+/)[0];
      return COMMANDS.filter((c) => c.cmd.startsWith(token));
    };

    const render = () => {
      const items = popupItems();
      if (items.length) selIdx = Math.min(selIdx, items.length - 1);
      const rows = wrapInput(buf, IN_CW);
      // locate cursor row/col
      curRow = 0; curCol = 0;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const rowEnd = i + 1 < rows.length ? rows[i + 1].start : buf.length + 1;
        if (pos < rowEnd || i === rows.length - 1) {
          curRow = i;
          curCol = Math.max(0, Math.min(pos - r.start, r.text.length));
          break;
        }
      }
      const lines = [];
      let popupRows = 0;
      if (items.length) {
        popupRows = 1 + Math.min(items.length, 9) + 1;
        lines.push(C.dim + "  commands" + C.reset);
        items.slice(0, 9).forEach((it, i) => {
          const active = i === selIdx;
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
      lines.push(statusLine());
      return { text: lines.join("\n") + "\n", count: lines.length };
    };

    const draw = () => {
      const { text, count } = render();
      if (drawnLines) {
        process.stdout.write("\x1b[" + drawnLines + "A");
        for (let i = 0; i < drawnLines; i++) process.stdout.write("\x1b[2K\n");
        process.stdout.write("\x1b[" + drawnLines + "A");
      }
      process.stdout.write(text);
      drawnLines = count;
    };

    const cleanup = () => {
      if (drawnLines) {
        process.stdout.write("\x1b[" + drawnLines + "A");
        for (let i = 0; i < drawnLines; i++) process.stdout.write("\x1b[2K\n");
        process.stdout.write("\x1b[" + drawnLines + "A");
        drawnLines = 0;
      }
      process.stdout.write("\r");
    };

    process.stdout.write(C.hide);
    process.stdin.setRawMode(true);
    draw();

    const finish = (val) => {
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode(false);
      process.stdout.write(C.show);
      cleanup();
      if (val.trim()) inputHistory.push(val);
      console.log(C.green + C.bold + "❭ " + C.reset + val);
      resolve(val);
    };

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
        if (ch === "\r" || ch === "\n" || ch === "\t" || ch === "\x7f" || ch === "\b" || ch === "\x03" || ch === "\x04") {
          tokens.push(ch); i++; continue;
        }
        let j = i;
        while (j < s.length && !/[\x00-\x1f\x7f]/.test(s[j]) && s[j] !== "\x1b") j++;
        tokens.push(s.slice(i, j)); i = j;
      }
      return tokens;
    }

    const onData = (chunk) => {
      let s = chunk.toString();
      if (esc) { s = esc + s; esc = ""; }
      if (/\x1b\[[0-9;]*$/.test(s) || s === "\x1b") { esc = s; return; }
      for (const tok of tokenize(s)) handleKey(tok);
    };

    const handleKey = (s) => {
      const items = popupItems();
      const popupOpen = items.length > 0;

      if (s === "\x1b[A") { // up
        if (popupOpen) selIdx = (selIdx + items.length - 1) % items.length;
        else if (histIdx < inputHistory.length - 1) {
          histIdx++;
          buf = inputHistory[inputHistory.length - 1 - histIdx] || "";
          pos = buf.length; selIdx = 0;
        }
        draw(); return;
      }
      if (s === "\x1b[B") { // down
        if (popupOpen) selIdx = (selIdx + 1) % items.length;
        else if (histIdx > 0) {
          histIdx--;
          buf = inputHistory[inputHistory.length - 1 - histIdx] || "";
          pos = buf.length; selIdx = 0;
        } else if (histIdx === 0) { histIdx = -1; buf = ""; pos = 0; selIdx = 0; }
        draw(); return;
      }
      if (s === "\x1b[C") { pos = Math.min(buf.length, pos + 1); draw(); return; }
      if (s === "\x1b[D") { pos = Math.max(0, pos - 1); draw(); return; }
      if (s === "\x1b[H" || s === "\x1b[1~" || s === "\x1b[7~") { pos = 0; draw(); return; }
      if (s === "\x1b[F" || s === "\x1b[4~" || s === "\x1b[8~") { pos = buf.length; draw(); return; }
      if (s === "\x1b") { selIdx = 0; draw(); return; }

      if (s === "\t") {
        if (popupOpen) {
          buf = items[selIdx].cmd + " ";
          pos = buf.length; selIdx = 0;
          draw();
        }
        return;
      }
      if (s === "\r" || s === "\n") { histIdx = -1; selIdx = 0; finish(buf); return; }
      if (s === "\x7f" || s === "\b") {
        if (pos > 0) { buf = buf.slice(0, pos - 1) + buf.slice(pos); pos--; selIdx = 0; }
        draw(); return;
      }
      if (s === "\x03") { finish(""); return; }
      if (s === "\x04") { finish("/exit"); return; }
      if (s && !/^[\x00-\x1f\x7f]/.test(s)) {
        buf = buf.slice(0, pos) + s + buf.slice(pos);
        pos += s.length;
        selIdx = 0;
        draw();
      }
    };
    process.stdin.on("data", onData);
  });
}

// ---------- IO / main loop ----------
async function runTurn(messages, input) {
  messages.push({ role: "user", content: input });
  const t0 = Date.now();
  const tc0 = stats.toolCalls;
  startQueueReader();
  let reply;
  try { reply = await agent(messages, t0); }
  finally { stopQueueReader(); }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const didWork = stats.toolCalls > tc0;
  console.log();
  console.log(C.gray + "  jake" + C.reset + C.dim + " · " + secs + "s · " + (lastModel ? shortModel(lastModel) : "auto") +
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
