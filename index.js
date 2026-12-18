import { execSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const debugFile = fileURLToPath(new URL("./tg-bridge.debug.log", import.meta.url));
function dbg(...args) {
  try {
    appendFileSync(debugFile, `${new Date().toISOString()} ${args.join(" ")}\n`);
  } catch {}
}

// Настройки берутся из process.env, а если там пусто — из файла tg-bridge.env рядом с плагином.
// TG_BOT_TOKEN=...   TG_CHAT_IDS=-100111...,-100222...
// TG_ALLOWED_USER_IDS=111...,222... — кому разрешено запускать промты из Telegram (пусто = выключено)
// TG_VOICE_ENABLED=1|0 — вкл/выкл приём голосовых (по умолчанию 1)
// TG_STT_URL (полный URL Whisper-совместимого /audio/transcriptions), TG_STT_API_KEY, TG_STT_MODEL (по умолчанию whisper-1)
// TG_STT_AUTOSTART=1|0 — сам поднимать локальный stt_server.py, если TG_STT_URL указывает на 127.0.0.1/localhost
// STT_MODEL, STT_LANGUAGE, STT_DEVICE, STT_COMPUTE, FFMPEG_BIN, STT_PYTHON, TG_STT_SCRIPT — настройки автозапуска STT
function boolEnv(v, def = true) {
  if (v === undefined || v === null || String(v).trim() === "") return def;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

function loadConfig() {
  const fromFile = {};
  try {
    const file = fileURLToPath(new URL("./tg-bridge.env", import.meta.url));
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*?)\s*$/);
      if (m) fromFile[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {}
  const env = { ...fromFile, ...process.env };
  return {
    token: env.TG_BOT_TOKEN || "",
    chatIds: [
      ...new Set(
        (env.TG_CHAT_IDS || env.TG_CHAT_ID || "")
          .split(/[,\s]+/)
          .filter(Boolean)
      ),
    ],
    allowedUserIds: [
      ...new Set((env.TG_ALLOWED_USER_IDS || "").split(/[,\s]+/).filter(Boolean)),
    ],
    sttUrl: env.TG_STT_URL || "",
    sttKey: env.TG_STT_API_KEY || "",
    sttModel: env.TG_STT_MODEL || "whisper-1",
    voiceEnabled: boolEnv(env.TG_VOICE_ENABLED, true),
    sttAutostart: boolEnv(env.TG_STT_AUTOSTART, false),
    sttPython: env.STT_PYTHON || "python",
    sttScript: env.TG_STT_SCRIPT || "",
    sttServerEnv: Object.fromEntries(
      ["STT_MODEL", "STT_LANGUAGE", "STT_DEVICE", "STT_COMPUTE", "FFMPEG_BIN", "STT_PORT"]
        .filter((k) => env[k] !== undefined && env[k] !== "")
        .map((k) => [k, env[k]])
    ),
  };
}

const {
  token,
  chatIds,
  allowedUserIds,
  sttUrl,
  sttKey,
  sttModel,
  voiceEnabled,
  sttAutostart,
  sttPython,
  sttScript,
  sttServerEnv,
} = loadConfig();
dbg(
  `module loaded: token=${token ? "yes" : "no"} chats=${chatIds.join(",")} users=${allowedUserIds.join(",") || "-"} voice=${voiceEnabled ? "on" : "off"} sttAutostart=${sttAutostart ? "on" : "off"}`
);

// Telegram не умеет рисовать markdown-таблицы, поэтому превращаем их в читаемые списки.
function isTableSep(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function tablesToText(text) {
  const lines = String(text || "").split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      lines[i + 1].includes("|") &&
      isTableSep(lines[i + 1])
    ) {
      const headers = splitRow(line);
      let j = i + 2;
      let rows = 0;
      while (
        j < lines.length &&
        lines[j].trim() &&
        lines[j].includes("|") &&
        !isTableSep(lines[j])
      ) {
        const cells = splitRow(lines[j]);
        if (headers.length <= 2) {
          const parts = [cells[0], cells.slice(1).filter(Boolean).join(" — ")].filter(Boolean);
          out.push(`• ${parts.join(" — ")}`);
        } else {
          const pairs = cells
            .map((c, k) => (c ? `${headers[k] || ""}: ${c}` : ""))
            .filter(Boolean);
          out.push(`• ${pairs.join(" · ")}`);
        }
        rows++;
        j++;
      }
      if (rows > 0) {
        i = j - 1;
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

function cleanMd(text, limit, singleLine = false) {
  let s = tablesToText(text)
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/[`*_[\]]/g, "");
  s = singleLine ? s.replace(/\s+/g, " ") : s.replace(/\n{3,}/g, "\n\n");
  return s.trim().slice(0, limit);
}

function makeRequestBlock(userText, htmlBudget = Infinity) {
  let raw = cleanMd(userText, 300, true);
  while (raw) {
    const block = `📝 <b>Запрос:</b> ${esc(raw)}`;
    if (block.length <= htmlBudget) return block;
    raw = raw.slice(0, Math.max(0, raw.length - 20)).trimEnd();
  }
  return "";
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function fmtNum(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

const INFO_KEYBOARD = {
  inline_keyboard: [
    [
      { text: "ℹ️ Инфо", callback_data: "info" },
      { text: "▶️ Продолжить", callback_data: "continue" },
    ],
  ],
};
const INFO_CARD_KEYBOARD = {
  inline_keyboard: [
    [
      { text: "🔄 Обновить", callback_data: "info_refresh" },
      { text: "📄 Дифф", callback_data: "diff" },
    ],
    [
      { text: "🧹 Compact", callback_data: "compact" },
      { text: "🧾 Лог", callback_data: "log" },
    ],
    [{ text: "🗑 Скрыть", callback_data: "close" }],
  ],
};
const STOP_KEYBOARD = {
  inline_keyboard: [[{ text: "⏹ Остановить", callback_data: "stop" }]],
};

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} мин ${s % 60} с` : `${m} мин`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} ч ${m % 60} мин` : `${h} ч`;
}

function applyEmphasis(s) {
  return s
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/__([^_\n]+)__/g, "<b>$1</b>")
    .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>")
    .replace(/(^|[^\w_])_([^_\n]+)_(?![\w_])/g, "$1<i>$2</i>");
}

// Markdown -> Telegram HTML: код, ссылки, жирный/курсив/зачёркнутый, заголовки, цитаты, списки.
function renderInline(raw) {
  let s = esc(raw);
  const stash = [];
  const put = (html) => {
    stash.push(html);
    return `\u0000${stash.length - 1}\u0000`;
  };
  s = s.replace(/`([^`\n]+)`/g, (_, code) => put(`<code>${code}</code>`));
  s = s.replace(/(!?)\[([^\]]*)\]\(([^)\s]+)\)/g, (m, bang, label, url) => {
    if (/^(https?:|mailto:|tg:)/i.test(url) || url.startsWith("#")) {
      const a = `<a href="${url.replace(/"/g, "&quot;")}">${applyEmphasis(label || url)}</a>`;
      return put(bang ? `🖼️ ${a}` : a);
    }
    return put(`${bang ? "🖼️" : "📎"} ${applyEmphasis(label || url)}`);
  });
  let out = applyEmphasis(s);
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)] ?? "");
  return out;
}

function mdToHtml(raw) {
  const lines = tablesToText(raw).replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*```+\s*([\w+#.-]*)\s*$/);
    if (fence) {
      const lang = fence[1];
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```+\s*$/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const cls = lang ? ` class="language-${esc(lang)}"` : "";
      out.push(`<pre><code${cls}>${esc(buf.join("\n"))}</code></pre>`);
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(renderInline(lines[i].replace(/^\s*>\s?/, "")));
        i++;
      }
      out.push(`<blockquote>${buf.join("\n")}</blockquote>`);
      continue;
    }
    const heading = line.match(/^\s*#{1,6}\s+(.*)$/);
    if (heading) {
      out.push(`<b>${renderInline(heading[1].replace(/\s+#+\s*$/, ""))}</b>`);
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      i++;
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    if (bullet) {
      out.push(`• ${renderInline(bullet[1])}`);
      i++;
      continue;
    }
    if (!line.trim()) {
      out.push("");
      i++;
      continue;
    }
    out.push(renderInline(line));
    i++;
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function splitLongPiece(piece, maxRendered) {
  const out = [];
  let cur = "";
  for (const word of piece.split(/(?<=\s)/)) {
    const cand = cur + word;
    if (mdToHtml(cand).length <= maxRendered) {
      cur = cand;
      continue;
    }
    if (cur.trim()) {
      out.push(cur.trim());
      cur = "";
    }
    if (mdToHtml(word).length <= maxRendered) {
      cur = word;
      continue;
    }
    let buf = "";
    for (const ch of word) {
      if (buf && mdToHtml(buf + ch).length > maxRendered) {
        out.push(buf);
        buf = ch;
      } else {
        buf += ch;
      }
    }
    cur = buf;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Режет длинный markdown на куски, каждый из которых влезает в сообщение Telegram,
// по границам абзацев/строк/блоков кода, не разрывая слова и не теряя смысл.
function splitMarkdown(md, maxRendered) {
  const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
  const chunks = [];
  let cur = "";
  const fits = (s) => mdToHtml(s).length <= maxRendered;
  const flush = () => {
    if (cur.trim()) chunks.push(cur.trim());
    cur = "";
  };
  const add = (piece) => {
    const cand = cur ? `${cur}\n${piece}` : piece;
    if (fits(cand)) {
      cur = cand;
      return;
    }
    flush();
    if (fits(piece)) {
      cur = piece;
      return;
    }
    for (const sub of splitLongPiece(piece, maxRendered)) {
      const c2 = cur ? `${cur}\n${sub}` : sub;
      if (fits(c2)) {
        cur = c2;
      } else {
        flush();
        cur = sub;
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```+\s*([\w+#.-]*)\s*$/);
    if (fence) {
      const lang = fence[1];
      const block = [line];
      let j = i + 1;
      while (j < lines.length) {
        block.push(lines[j]);
        if (/^\s*```+\s*$/.test(lines[j])) break;
        j++;
      }
      i = Math.min(j, lines.length - 1);
      const whole = block.join("\n");
      if (fits(whole)) {
        add(whole);
      } else {
        flush();
        const lastClosed = /^\s*```+\s*$/.test(block[block.length - 1] || "");
        const content = block.slice(1, lastClosed ? -1 : undefined);
        const open = "```" + lang;
        let part = [];
        for (const cl of content) {
          const cand = [open, ...part, cl, "```"].join("\n");
          if (!fits(cand) && part.length) {
            chunks.push([open, ...part, "```"].join("\n"));
            part = [cl];
          } else {
            part.push(cl);
          }
        }
        if (part.length) chunks.push([open, ...part, "```"].join("\n"));
      }
      continue;
    }
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      lines[i + 1].includes("|") &&
      isTableSep(lines[i + 1])
    ) {
      const block = [line, lines[i + 1]];
      let j = i + 2;
      while (
        j < lines.length &&
        lines[j].trim() &&
        lines[j].includes("|") &&
        !isTableSep(lines[j])
      ) {
        block.push(lines[j]);
        j++;
      }
      i = j - 1;
      add(block.join("\n"));
      continue;
    }
    add(line);
  }
  flush();
  return chunks;
}

const inboxDir = fileURLToPath(new URL("./tg-bridge.inbox", import.meta.url));
const MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".zip": "application/zip",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
};

function mimeByExt(p) {
  return MIME[extname(p).toLowerCase()] || "application/octet-stream";
}

async function callTgFile(method, fields, fieldName, filePath) {
  try {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined && v !== null) {
        form.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      }
    }
    const name = basename(filePath);
    form.append(fieldName, new Blob([readFileSync(filePath)], { type: mimeByExt(name) }), name);
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      body: form,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.ok === false) {
      return { ok: false, description: data?.description || `HTTP ${res.status}` };
    }
    return { ok: true, result: data.result };
  } catch (e) {
    return { ok: false, description: e?.message || String(e) };
  }
}

const IMG_EXT = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

// Картинки, приложенные к промту в TUI/CLI (в тексте они видны как «Image 1»),
// отправляем первым сообщением ответа: альбомом с подписью «заголовок + запрос»,
// а Итог ниже — реплаем на этот альбом. Возвращает chatId -> message_id альбома.
async function sendRequestAlbum(images, projectKey, caption, sessionID) {
  const anchors = new Map();
  const valid = images.filter((img) =>
    ["image/jpeg", "image/png", "image/webp"].includes(img.mime)
  );
  if (!valid.length) return anchors;
  mkdirSync(inboxDir, { recursive: true });

  for (const chatId of chatIds) {
    const files = [];
    try {
      for (const img of valid) {
        const ext = IMG_EXT[img.mime] || ".jpg";
        const tmp = join(
          inboxDir,
          `tg-request-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`
        );
        writeFileSync(tmp, Buffer.from(img.data, "base64"));
        if (statSync(tmp).size > 9 * 1024 * 1024) {
          try {
            unlinkSync(tmp);
          } catch {}
          continue;
        }
        files.push(tmp);
      }
      if (!files.length) continue;

      const threadId = readTopics()[`${chatId}|${projectKey}`];
      const baseFields = { chat_id: chatId };
      if (threadId) baseFields.message_thread_id = threadId;

      let messageId;
      if (files.length === 1) {
        const res = await callTgFile(
          "sendPhoto",
          { ...baseFields, caption, parse_mode: "HTML" },
          "photo",
          files[0]
        );
        if (!res.ok) {
          dbg(`send request album failed chat=${chatId}: ${res.description}`);
          continue;
        }
        messageId = res.result?.message_id;
      } else {
        const form = new FormData();
        for (const [k, v] of Object.entries(baseFields)) form.append(k, String(v));
        const media = files.map((_, i) => ({
          type: "photo",
          media: `attach://photo${i}`,
          ...(i === 0 ? { caption, parse_mode: "HTML" } : {}),
        }));
        form.append("media", JSON.stringify(media));
        files.forEach((file, i) => {
          form.append(
            `photo${i}`,
            new Blob([readFileSync(file)], { type: mimeByExt(file) }),
            basename(file)
          );
        });
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMediaGroup`, {
          method: "POST",
          body: form,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || data?.ok === false) {
          dbg(
            `send request album failed chat=${chatId}: ${data?.description || res.status}`
          );
          continue;
        }
        messageId = Array.isArray(data.result) ? data.result[0]?.message_id : undefined;
      }

      if (messageId) {
        anchors.set(chatId, messageId);
        saveMessage(chatId, messageId, sessionID);
        dbg(`request album chat=${chatId} msg=${messageId} photos=${files.length}`);
      }
    } catch (e) {
      dbg(`send request album error: ${e?.message || e}`);
    } finally {
      for (const file of files) {
        try {
          unlinkSync(file);
        } catch {}
      }
    }
  }
  return anchors;
}

function extractLocalFiles(md, workdir) {
  const files = [];
  const seen = new Set();
  const re = /(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = re.exec(md))) {
    const target = m[3].trim().replace(/^<|>$/g, "");
    if (!target || /^(https?:|mailto:|tg:|data:|#)/i.test(target)) continue;
    const path = isAbsolute(target) ? target : resolve(workdir, target);
    if (seen.has(path)) continue;
    try {
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    seen.add(path);
    const image = [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(extname(path).toLowerCase());
    files.push({ path, image });
  }
  return files;
}

async function downloadTelegramFile(fileId, name) {
  const info = await callTg("getFile", { file_id: fileId });
  if (!info.ok) return { error: info.description || "getFile failed" };
  const filePath = info.result?.file_path;
  if (!filePath) return { error: "нет file_path" };
  try {
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    mkdirSync(inboxDir, { recursive: true });
    const safe =
      String(name || basename(filePath))
        .replace(/[^\p{L}\p{N}._-]+/gu, "_")
        .slice(-80) || "file";
    const path = join(inboxDir, `${Date.now()}-${safe}`);
    writeFileSync(path, buf);
    return { path, name: safe };
  } catch (e) {
    return { error: e?.message || String(e) };
  }
}

async function transcribeFile(path, mime) {
  try {
    const form = new FormData();
    form.append("model", sttModel);
    form.append("file", new Blob([readFileSync(path)], { type: mime || mimeByExt(path) }), basename(path));
    const headers = sttKey ? { Authorization: `Bearer ${sttKey}` } : {};
    const res = await fetch(sttUrl, { method: "POST", headers, body: form });
    const data = await res.json().catch(() => null);
    if (!res.ok) return { error: data?.error?.message || `HTTP ${res.status}` };
    const text = String(data?.text || data?.transcription || "").trim();
    return text ? { text } : { error: "пустой ответ STT" };
  } catch (e) {
    return { error: e?.message || String(e) };
  }
}

function localSttTarget() {
  if (!sttUrl) return null;
  try {
    const u = new URL(sttUrl);
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname)) return null;
    return { base: u.origin, port: u.port || (u.protocol === "https:" ? "443" : "80") };
  } catch {
    return null;
  }
}

async function sttHealthy(base) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1200);
  try {
    const res = await fetch(`${base}/health`, { signal: ctrl.signal });
    const data = await res.json().catch(() => null);
    return !!(res.ok && data?.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let sttStarting = null;
const sttLockFile = fileURLToPath(new URL("./tg-bridge.stt.lock", import.meta.url));

async function waitSttHealth(base, attempts = 160) {
  for (let i = 0; i < attempts; i++) {
    await sleep(500);
    if (await sttHealthy(base)) return true;
  }
  return false;
}

// Автозапуск локального stt_server.py: если голосовые включены, STT на 127.0.0.1/localhost
// и включён TG_STT_AUTOSTART, поднимаем сервер (или переиспользуем уже запущенный).
// Lock-файл не даёт нескольким экземплярам плагина (по одному на проект) запустить несколько серверов.
async function ensureSttServer() {
  if (!sttAutostart) return false;
  const target = localSttTarget();
  if (!target) return false;
  if (await sttHealthy(target.base)) return true;
  if (sttStarting) return sttStarting;
  sttStarting = (async () => {
    let ownsLock = false;
    try {
      try {
        if (Date.now() - statSync(sttLockFile).mtimeMs > 120000) {
          try {
            unlinkSync(sttLockFile);
          } catch {}
        }
      } catch {}
      try {
        writeFileSync(sttLockFile, `${process.pid}-${Date.now()}`, { flag: "wx" });
        ownsLock = true;
      } catch {}

      if (!ownsLock) {
        // Другой экземпляр уже запускает сервер — просто ждём, когда поднимется.
        return await waitSttHealth(target.base);
      }
      if (await sttHealthy(target.base)) return true;

      const script =
        sttScript || fileURLToPath(new URL("./stt_server.py", import.meta.url));
      if (!existsSync(script)) {
        dbg(`stt autostart: script not found: ${script}`);
        return false;
      }
      const env = { ...process.env, ...sttServerEnv };
      const child = spawn(sttPython, [script, "--port", target.port], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env,
      });
      child.on("error", (e) => dbg(`stt autostart spawn error: ${e?.message || e}`));
      child.unref();
      dbg(`stt autostart: spawned pid=${child.pid} port=${target.port}`);
      const ready = await waitSttHealth(target.base);
      dbg(ready ? "stt autostart: ready" : "stt autostart: not ready after 80s");
      return ready;
    } catch (e) {
      dbg(`stt autostart error: ${e?.message || e}`);
      return false;
    } finally {
      if (ownsLock) {
        try {
          unlinkSync(sttLockFile);
        } catch {}
      }
      sttStarting = null;
    }
  })();
  return sttStarting;
}

const topicsFile = fileURLToPath(new URL("./tg-bridge.topics.json", import.meta.url));
const messagesFile = fileURLToPath(new URL("./tg-bridge.messages.json", import.meta.url));
const offsetFile = fileURLToPath(new URL("./tg-bridge.offset.json", import.meta.url));
const lockFile = fileURLToPath(new URL("./tg-bridge.poller.lock", import.meta.url));
const projectsFile = fileURLToPath(new URL("./tg-bridge.projects.json", import.meta.url));
const promptsFile = fileURLToPath(new URL("./tg-bridge.prompts.json", import.meta.url));
const seenDir = fileURLToPath(new URL("./tg-bridge.seen", import.meta.url));

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function readTopics() {
  return readJson(topicsFile, {});
}

function topicProjectDir(chatId, threadId) {
  for (const [k, v] of Object.entries(readTopics())) {
    const sep = k.indexOf("|");
    if (sep > 0 && k.slice(0, sep) === chatId && v === threadId) {
      const key = k.slice(sep + 1);
      return readJson(projectsFile, {})[key] || key;
    }
  }
  return "";
}

// Реальный (не lowercased) путь проекта, чтобы сессии из Telegram создавались
// в том же location, что и обычные, и не плодили дубли экземпляров плагина.
function registerProject(key, dir) {
  const map = readJson(projectsFile, {});
  const prev = map[key];
  if (!prev || (prev === prev.toLowerCase() && dir !== dir.toLowerCase())) {
    if (prev !== dir) {
      map[key] = dir;
      try {
        writeFileSync(projectsFile, JSON.stringify(map));
      } catch {}
    }
  }
}

// Один и тот же event может прийти в несколько экземпляров плагина — шлём уведомление один раз.
function claimEvent(key) {
  try {
    mkdirSync(seenDir, { recursive: true });
    writeFileSync(join(seenDir, encodeURIComponent(key)), "", { flag: "wx" });
    return true;
  } catch (e) {
    if (e?.code === "EEXIST") return false;
    dbg(`claim error: ${e?.message || e}`);
    return true;
  }
}

// Последнее входящее сообщение-промт из Telegram для сессии — чтобы ответить на него реплаем.
function savePromptOrigin(sessionID, chatId, messageId, text) {
  if (!sessionID || !messageId) return;
  const map = readJson(promptsFile, {});
  map[sessionID] = {
    chat: String(chatId),
    message: messageId,
    text: String(text || "").trim().slice(0, 500),
  };
  const keys = Object.keys(map);
  if (keys.length > 500) {
    for (const k of keys.slice(0, keys.length - 500)) delete map[k];
  }
  try {
    writeFileSync(promptsFile, JSON.stringify(map));
  } catch (e) {
    dbg(`prompts file: ${e?.message || e}`);
  }
}

function clearPromptOrigin(sessionID) {
  const map = readJson(promptsFile, {});
  const o = map[sessionID];
  if (!o) return;
  delete o.chat;
  delete o.message;
  delete o.text;
  if (!o.ackMessage) delete map[sessionID];
  try {
    writeFileSync(promptsFile, JSON.stringify(map));
  } catch {}
}

function saveAck(sessionID, chatId, messageId) {
  if (!sessionID || !messageId) return;
  const map = readJson(promptsFile, {});
  const o = map[sessionID] || (map[sessionID] = {});
  o.ackChat = String(chatId);
  o.ackMessage = messageId;
  try {
    writeFileSync(promptsFile, JSON.stringify(map));
  } catch {}
}

// Когда отчёт отправлен — убираем «⏳ Принял», чтобы не копить мусор в топике.
async function deleteAck(chatId, sessionID) {
  const map = readJson(promptsFile, {});
  const o = sessionID ? map[sessionID] : undefined;
  if (!o || !o.ackMessage || String(o.ackChat) !== chatId) return;
  const ackMessage = o.ackMessage;
  delete o.ackMessage;
  delete o.ackChat;
  if (!o.chat && !o.message) delete map[sessionID];
  try {
    writeFileSync(promptsFile, JSON.stringify(map));
  } catch {}
  const res = await callTg("deleteMessage", { chat_id: chatId, message_id: ackMessage });
  if (!res.ok) dbg(`delete ack failed: ${res.description}`);
}

// Какое сообщение бота какой сессии принадлежит — чтобы ответ (reply) продолжал ту же сессию.
function saveMessage(chatId, messageId, sessionID) {
  if (!messageId || !sessionID) return;
  const map = readJson(messagesFile, {});
  map[`${chatId}|${messageId}`] = sessionID;
  const keys = Object.keys(map);
  if (keys.length > 500) {
    for (const k of keys.slice(0, keys.length - 500)) delete map[k];
  }
  try {
    writeFileSync(messagesFile, JSON.stringify(map));
  } catch (e) {
    dbg(`messages file: ${e?.message || e}`);
  }
}

function updateTopics(fn) {
  const map = readTopics();
  fn(map);
  try {
    writeFileSync(topicsFile, JSON.stringify(map, null, 2));
  } catch (e) {
    console.error(`[tg-bridge] topics file: ${e?.message || e}`);
  }
}

async function callTg(method, payload, signal) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.ok === false) {
      return { ok: false, description: data?.description || `HTTP ${res.status}` };
    }
    return { ok: true, result: data.result };
  } catch (e) {
    return { ok: false, description: e?.message || String(e) };
  }
}

const noTopicsChats = new Set();
const chatQueues = new Map();

// Каждый проект получает свой топик в форуме; если форум недоступен — шлём в общий чат.
async function sendToChat(
  chatId,
  projectKey,
  topicName,
  text,
  sessionID,
  replyToPrompt = true,
  replyToMessageId = undefined,
  showInfo = false
) {
  const cacheKey = `${chatId}|${projectKey}`;
  const run = async () => {
    let threadId = readTopics()[cacheKey];

    const ensureTopic = async () => {
      if (threadId || noTopicsChats.has(chatId)) return;
      const name = (topicName || basename(projectKey) || "project").slice(0, 128);
      let created;
      for (let attempt = 1; attempt <= 3; attempt++) {
        created = await callTg("createForumTopic", { chat_id: chatId, name });
        if (created.ok) break;
        const desc = created.description || "";
        const definitive =
          /not a forum|chat_admin_required|not enough rights|need administrator rights|chat not found/i.test(
            desc
          );
        if (definitive) {
          noTopicsChats.add(chatId);
          break;
        }
        // Сетевой сбой/DNS/429/5xx — не повод навсегда отключать топики для этого чата.
        dbg(`createForumTopic transient fail attempt=${attempt} chat=${chatId}: ${desc}`);
        if (attempt < 3) await sleep(1500 * attempt);
      }
      if (created?.ok) {
        threadId = created.result.message_thread_id;
        updateTopics((m) => (m[cacheKey] = threadId));
        dbg(`topic created chat=${chatId} thread=${threadId} key=${cacheKey}`);
      } else if (noTopicsChats.has(chatId)) {
        dbg(`createForumTopic disabled chat=${chatId}: ${created?.description}`);
        console.error(`[tg-bridge] createForumTopic ${chatId}: ${created?.description}`);
      } else {
        dbg(
          `createForumTopic failed chat=${chatId} (fallback to General, retry next time): ${created?.description}`
        );
      }
    };

    await ensureTopic();

    const payload = {
      chat_id: chatId,
      text: text.slice(0, 4000),
      parse_mode: "HTML",
    };
    if (threadId) payload.message_thread_id = threadId;
    if (showInfo) payload.reply_markup = INFO_KEYBOARD;
    if (replyToMessageId) {
      payload.reply_parameters = {
        message_id: replyToMessageId,
        allow_sending_without_reply: true,
      };
    } else if (replyToPrompt) {
      const origin = sessionID ? readJson(promptsFile, {})[sessionID] : undefined;
      if (origin && String(origin.chat) === chatId && origin.message) {
        payload.reply_parameters = {
          message_id: origin.message,
          allow_sending_without_reply: true,
        };
      }
    }

    let res = await callTg("sendMessage", payload);
    if (!res.ok && threadId && /thread|topic/i.test(res.description || "")) {
      // Топик удалили — пересоздаём и пробуем ещё раз.
      updateTopics((m) => delete m[cacheKey]);
      threadId = undefined;
      await ensureTopic();
      if (threadId) payload.message_thread_id = threadId;
      else delete payload.message_thread_id;
      res = await callTg("sendMessage", payload);
    }

    if (!res.ok) {
      dbg(`sendMessage failed chat=${chatId} thread=${threadId}: ${res.description}`);
      console.error(`[tg-bridge] sendMessage ${chatId}: ${res.description}`);
      return undefined;
    }
    saveMessage(chatId, res.result?.message_id, sessionID);
    dbg(`sent chat=${chatId} thread=${threadId} msg=${res.result?.message_id || "-"}`);
    await deleteAck(chatId, sessionID);
    return res.result?.message_id;
  };

  const prev = chatQueues.get(cacheKey) || Promise.resolve();
  const next = prev.then(run, run);
  chatQueues.set(cacheKey, next);
  try {
    return await next;
  } finally {
    if (chatQueues.get(cacheKey) === next) chatQueues.delete(cacheKey);
  }
}

async function sendTg(
  text,
  projectKey,
  topicName,
  sessionID,
  replyToPrompt = true,
  showInfo = false
) {
  await Promise.all(
    chatIds.map((chatId) =>
      sendToChat(
        chatId,
        projectKey,
        topicName,
        text,
        sessionID,
        replyToPrompt,
        undefined,
        showInfo
      )
    )
  );
}

async function sendTgParts(parts, projectKey, topicName, sessionID, anchorIds) {
  const firstMsgIds = new Map();
  for (let i = 0; i < parts.length; i++) {
    await Promise.all(
      chatIds.map(async (chatId) => {
        const anchor = i === 0 ? anchorIds?.get(chatId) : undefined;
        const firstId = i > 0 ? firstMsgIds.get(chatId) : undefined;
        const msgId = await sendToChat(
          chatId,
          projectKey,
          topicName,
          parts[i],
          sessionID,
          i === 0 && !anchor,
          i === 0 ? anchor : firstId,
          i === 0
        );
        if (i === 0 && msgId) firstMsgIds.set(chatId, msgId);
      })
    );
  }
}

async function sendFilesToTopics(files, projectKey) {
  for (const chatId of chatIds) {
    const threadId = readTopics()[`${chatId}|${projectKey}`];
    for (const file of files) {
      let image = file.image;
      try {
        if (image && statSync(file.path).size > 9 * 1024 * 1024) image = false;
      } catch {
        continue;
      }
      const fields = { chat_id: chatId };
      if (threadId) fields.message_thread_id = threadId;
      const res = await callTgFile(
        image ? "sendPhoto" : "sendDocument",
        fields,
        image ? "photo" : "document",
        file.path
      );
      if (!res.ok) dbg(`send file failed ${basename(file.path)}: ${res.description}`);
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Long polling getUpdates может вести только один экземпляр плагина на все проекты.
function freshLock(owner) {
  try {
    if (readFileSync(lockFile, "utf8") !== owner) return false;
    writeFileSync(lockFile, owner);
    return true;
  } catch {
    return false;
  }
}

function acquireLock(owner) {
  try {
    if (Date.now() - statSync(lockFile).mtimeMs < 45000) return false;
    unlinkSync(lockFile);
  } catch {}
  try {
    writeFileSync(lockFile, owner, { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

function releaseLock(owner) {
  try {
    if (readFileSync(lockFile, "utf8") === owner) unlinkSync(lockFile);
  } catch {}
}

export default {
  id: "tg-bridge",
  async setup(ctx) {
    if (!token || chatIds.length === 0) {
      console.error("[tg-bridge] не настроен: нужны TG_BOT_TOKEN и TG_CHAT_IDS");
      return;
    }

    const workdir = ctx.location?.directory || process.cwd();
    const projectDir =
      ctx.location?.project?.canonical || ctx.location?.project?.directory || workdir;
    const projectName =
      ctx.location?.project?.name || basename(projectDir) || workdir.split(/[/\\]/).pop() || "";
    const projectKey = resolve(projectDir).toLowerCase();
    registerProject(projectKey, workdir);
    if (voiceEnabled && sttUrl && sttAutostart) {
      ensureSttServer().catch((e) => dbg(`stt autostart failed: ${e?.message || e}`));
    }
    try {
      for (const f of readdirSync(seenDir)) {
        const p = join(seenDir, f);
        if (Date.now() - statSync(p).mtimeMs > 2 * 24 * 3600 * 1000) unlinkSync(p);
      }
    } catch {}
    dbg(`setup workdir=${workdir} projectDir=${projectDir} name=${projectName}`);

    const sameDir = (dir) =>
      !dir || resolve(dir).toLowerCase() === resolve(workdir).toLowerCase();

    const controller = new AbortController();

    // Запускаем фоновую подписку на события сервера OpenCode v2
    (async () => {
      try {
        const stream = await ctx.event.subscribe({
          signal: controller.signal,
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
          ],
        });
        for await (const event of stream) {
          if (
            event.type !== "session.execution.succeeded" &&
            event.type !== "session.execution.failed" &&
            event.type !== "session.execution.interrupted"
          ) {
            continue;
          }
          const sessionID = event.data?.sessionID;
          if (!sessionID) continue;

          let info;
          try {
            const res = await ctx.session.get({ sessionID });
            info = res?.data || res;
          } catch (e) {
            console.error(`[tg-bridge] session: ${e?.message || e}`);
          }

          // Плагин загружен отдельно для каждого проекта — отвечает только «свой» экземпляр.
          if (!sameDir(info?.location?.directory)) continue;
          if (info?.parentID) continue; // подсессии субагентов не уведомляем
          const stamp = event.created || info?.time?.updated || info?.time?.idle;
          const eventKey = event.id || (stamp ? `${event.type}|${sessionID}|${stamp}` : "");
          if (eventKey && !claimEvent(eventKey)) {
            dbg(`duplicate ${event.type} session=${sessionID} skipped`);
            continue;
          }
          dbg(`event ${event.type} session=${sessionID} dir=${info?.location?.directory || "-"}`);

          if (event.type === "session.execution.succeeded") {
            const title = cleanMd(info?.title || "", 100, true) || projectName;
            let duration = "";
            let rawReply = "";
            let outFiles = [];
            let lastUserText = "";
            let requestImages = [];

            try {
              const res = await ctx.session.context({ sessionID });
              const list = res?.data || res || [];
              const lastUser = list.filter((m) => m?.type === "user").at(-1);
              lastUserText = String(lastUser?.text || "").trim();
              requestImages = (lastUser?.files || [])
                .filter((f) => String(f?.mime || "").startsWith("image/") && f?.data)
                .slice(0, 6)
                .map((f) => ({ data: f.data, mime: f.mime }));
              const start = lastUser?.time?.created;
              const assistantMsgs = list.filter(
                (m) =>
                  m?.type === "assistant" &&
                  (!start || !m?.time?.created || m.time.created >= start)
              );
              const lastMsg = assistantMsgs.at(-1);
              const end =
                lastMsg?.time?.completed ||
                lastMsg?.time?.created ||
                info?.time?.idle ||
                info?.time?.updated;
              if (start && end && end >= start) {
                duration = formatDuration(end - start);
              }
              const text = (lastMsg?.content || [])
                .filter((p) => p.type === "text")
                .map((p) => p.text)
                .join("\n");
              if (text) {
                rawReply =
                  text.length > 30000
                    ? text.slice(0, 30000).trimEnd() + "\n\n…(ответ слишком длинный, обрезано)"
                    : text.trim();
                outFiles = extractLocalFiles(text, workdir);
              }
            } catch (e) {
              console.error(`[tg-bridge] context: ${e?.message || e}`);
            }

            const origin = readJson(promptsFile, {})[sessionID];
            const fromTelegram = !!(
              origin &&
              origin.message &&
              (!origin.text || lastUserText.slice(0, 500) === origin.text)
            );
            if (origin && !fromTelegram) clearPromptOrigin(sessionID);

            const head = `🟢 <b>${esc(title)}</b>${duration ? ` — ${duration}` : ""}`;
            const requestBlock =
              !fromTelegram && lastUserText ? makeRequestBlock(lastUserText) : "";
            const top = requestBlock ? `${head}\n\n${requestBlock}` : head;

            // Вложения из TUI/CLI прикрепляем к первому сообщению ответа: альбом с подписью
            // «заголовок + запрос», а «Итог» приходит реплаем уже на этот альбом.
            let anchorIds = null;
            if (!fromTelegram && requestImages.length) {
              const limitedRequest =
                !fromTelegram && lastUserText
                  ? makeRequestBlock(lastUserText, Math.max(0, 1000 - head.length - 4))
                  : "";
              const caption = limitedRequest ? `${head}\n\n${limitedRequest}` : head;
              anchorIds = await sendRequestAlbum(
                requestImages,
                projectKey,
                caption,
                sessionID
              );
              if (!anchorIds.size) anchorIds = null;
            }
            const albumSent = !!anchorIds;
            const baseTop = albumSent ? "" : top;
            const withTop = (body) => (baseTop ? `${baseTop}\n\n${body}` : body);

            const parts = [];
            if (!rawReply) {
              parts.push(albumSent ? "💬 <b>Итог:</b>" : baseTop);
            } else if (rawReply.length <= 350) {
              parts.push(withTop(`💬 <b>Итог:</b>\n${mdToHtml(rawReply)}`));
            } else {
              const lines = rawReply.split("\n");
              const firstIdx = Math.max(0, lines.findIndex((l) => l.trim()));
              const firstPlain = cleanMd(lines[firstIdx] || "", 300, true);
              const brief =
                firstPlain.length > 297 ? firstPlain.slice(0, 297).trimEnd() + "…" : firstPlain;
              const restRaw = lines.slice(firstIdx + 1).join("\n").trim() || rawReply;
              const chunks = splitMarkdown(restRaw, 3000);
              if (chunks.length <= 1) {
                const restHtml = mdToHtml(chunks[0] || restRaw);
                parts.push(
                  withTop(
                    `💬 <b>Итог:</b>\n${esc(brief)}${restHtml ? `\n<blockquote expandable>${restHtml}</blockquote>` : ""}`
                  )
                );
              } else {
                chunks.forEach((chunk, idx) => {
                  const html = mdToHtml(chunk);
                  if (idx === 0) {
                    parts.push(
                      withTop(
                        `💬 <b>Итог:</b>\n${esc(brief)}\n<blockquote expandable>${html}</blockquote>`
                      )
                    );
                  } else {
                    parts.push(
                      `📄 <b>${esc(title)}</b> · ${idx + 1}/${chunks.length}\n\n<blockquote expandable>${html}</blockquote>`
                    );
                  }
                });
              }
            }

            await sendTgParts(parts, projectKey, projectName, sessionID, anchorIds);
            await sendFilesToTopics(outFiles, projectKey);
          } else if (event.type === "session.execution.interrupted") {
            const title = cleanMd(info?.title || "", 100, true) || projectName;
            await sendTg(
              `⏹ <b>${esc(title)}</b> — остановлено`,
              projectKey,
              projectName,
              sessionID,
              true,
              true
            );
          } else {
            const errText = cleanMd(event.data?.error?.message, 300, true);
            await sendTg(
              `🔴 <b>Ошибка в проекте ${esc(projectName)}</b>\nАгент остановился, проверьте терминал.${errText ? `\n${esc(errText)}` : ""}`,
              projectKey,
              projectName,
              sessionID,
              true,
              true
            );
          }
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          dbg(`event stream error: ${e?.message || e}`);
          console.error(`[tg-bridge] event stream: ${e?.message || e}`);
        }
      }
    })();

    // Нажатия inline-кнопок: ℹ️ Инфо, ▶️ Продолжить, ⏹ Остановить, дифф/compact/лог.
    const getSessionInfo = async (sessionID) => {
      try {
        const r = await ctx.session.get({ sessionID });
        return r?.data || r;
      } catch {
        return undefined;
      }
    };

    const buildInfoCard = async (sessionID, chatId, threadId) => {
      let info;
      let lastAssistant;
      if (sessionID) {
        try {
          info = await getSessionInfo(sessionID);
          const cr = await ctx.session.context({ sessionID });
          const list = cr?.data || cr || [];
          lastAssistant = list.filter((m) => m?.type === "assistant").at(-1);
        } catch (e) {
          dbg(`info lookup error: ${e?.message || e}`);
        }
      }

      let projectDir = info?.location?.directory || "";
      if (!projectDir) projectDir = topicProjectDir(chatId, threadId);

      const model = info?.model || lastAssistant?.model;
      const modelText = model
        ? `${model.providerID || "?"}/${model.id || "?"}${model.variant ? "#" + model.variant : ""}`
        : "—";
      const agent = info?.agent || lastAssistant?.agent || "—";
      const tokens = info?.tokens || lastAssistant?.tokens;
      const cost = info?.cost ?? lastAssistant?.cost;

      const lines = ["⚙️ <b>Техническая информация</b>"];
      const projectName = projectDir ? basename(projectDir) : "—";
      lines.push(
        `📁 Проект: <b>${esc(projectName)}</b>${projectDir ? ` (<code>${esc(projectDir)}</code>)` : ""}${threadId ? ` · топик ${threadId}` : ""}`
      );
      if (projectDir) {
        try {
          const branch = execSync("git rev-parse --abbrev-ref HEAD", {
            cwd: projectDir,
            stdio: ["ignore", "pipe", "ignore"],
          })
            .toString()
            .trim();
          const changes = execSync("git status --short", {
            cwd: projectDir,
            stdio: ["ignore", "pipe", "ignore"],
          })
            .toString()
            .trim();
          const count = changes ? changes.split("\n").length : 0;
          lines.push(`🌿 Ветка: <code>${esc(branch)}</code> · изменений: ${count}`);
        } catch {}
      }
      lines.push(`🧠 Модель: <code>${esc(modelText)}</code>`);
      lines.push(`🤖 Агент: <code>${esc(String(agent))}</code>`);
      if (tokens) {
        const tk = [`${fmtNum(tokens.input)} → ${fmtNum(tokens.output)}`];
        if (tokens.cache?.read) tk.push(`кэш ${fmtNum(tokens.cache.read)}`);
        lines.push(`🧮 Токены: ${tk.join(" · ")}`);
      }
      if (Number.isFinite(cost)) lines.push(`💰 Стоимость: $${cost.toFixed(4)}`);
      if (sessionID) lines.push(`🆔 Сессия: <code>${esc(sessionID)}</code>`);
      if (info?.title) {
        lines.push(`🏷 Название: ${esc(cleanMd(info.title, 100, true))}`);
      }

      let sttLine;
      if (!voiceEnabled) sttLine = "выкл (TG_VOICE_ENABLED=0)";
      else if (!sttUrl) sttLine = "не настроен";
      else {
        const target = localSttTarget();
        if (target) {
          const up = await sttHealthy(target.base);
          sttLine = `вкл · локальный (${up ? "на связи" : "не отвечает"})`;
        } else {
          let host = sttUrl;
          try {
            host = new URL(sttUrl).host;
          } catch {}
          sttLine = `вкл · внешний (${esc(host)})`;
        }
      }
      lines.push(`🎤 Голос: ${sttLine}`);

      return { text: lines.join("\n").slice(0, 4000), projectDir };
    };

    const handleCallback = async (cq) => {
      const cqId = cq?.id;
      const chatId = String(cq?.message?.chat?.id ?? "");
      const fromId = String(cq?.from?.id ?? "");
      const answer = async (text, alert = false) => {
        const payload = { callback_query_id: cqId };
        if (text) {
          payload.text = text.slice(0, 200);
          if (alert) payload.show_alert = true;
        }
        await callTg("answerCallbackQuery", payload);
      };
      if (!cqId || !chatIds.includes(chatId)) return;
      if (!allowedUserIds.includes(fromId)) {
        dbg(`callback denied from=${fromId}`);
        await answer();
        return;
      }

      const data = String(cq.data || "");
      const messageId = cq.message?.message_id;
      const threadId = cq.message?.message_thread_id;
      const threadField = threadId ? { message_thread_id: threadId } : {};

      if (data === "close") {
        const del = await callTg("deleteMessage", { chat_id: chatId, message_id: messageId });
        await answer(del.ok ? "" : "Не удалось удалить (старше 48 ч?)");
        return;
      }

      if (data === "info") {
        const sessionID = readJson(messagesFile, {})[`${chatId}|${messageId}`];
        const card = await buildInfoCard(sessionID, chatId, threadId);
        const res = await callTg("sendMessage", {
          chat_id: chatId,
          ...threadField,
          text: card.text,
          parse_mode: "HTML",
          reply_markup: INFO_CARD_KEYBOARD,
          reply_parameters: {
            message_id: messageId,
            allow_sending_without_reply: true,
          },
        });
        if (res.ok) saveMessage(chatId, res.result?.message_id, sessionID);
        dbg(
          `callback info session=${sessionID || "-"} ok=${res.ok} msg=${res.result?.message_id || "-"}`
        );
        await answer(res.ok ? "Инфо отправлено" : "Не удалось отправить инфо");
        return;
      }

      if (data === "info_refresh") {
        const sessionID = readJson(messagesFile, {})[`${chatId}|${messageId}`];
        const card = await buildInfoCard(sessionID, chatId, threadId);
        const edit = await callTg("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: card.text,
          parse_mode: "HTML",
          reply_markup: INFO_CARD_KEYBOARD,
        });
        if (edit.ok) await answer("Обновлено");
        else if (/not modified/i.test(edit.description || "")) await answer("Без изменений");
        else await answer("Не удалось обновить");
        return;
      }

      if (data === "diff") {
        const sessionID = readJson(messagesFile, {})[`${chatId}|${messageId}`];
        const info = sessionID ? await getSessionInfo(sessionID) : undefined;
        const projectDir = info?.location?.directory || topicProjectDir(chatId, threadId);
        if (!projectDir) {
          await answer("Проект не найден");
          return;
        }
        let branch = "";
        let diff = "";
        try {
          branch = execSync("git rev-parse --abbrev-ref HEAD", {
            cwd: projectDir,
            stdio: ["ignore", "pipe", "ignore"],
          })
            .toString()
            .trim();
        } catch {}
        try {
          diff = execSync("git -c core.quotepath=false diff HEAD --no-color --no-ext-diff", {
            cwd: projectDir,
            stdio: ["ignore", "pipe", "pipe"],
            maxBuffer: 20 * 1024 * 1024,
          }).toString();
        } catch {
          try {
            diff = execSync("git -c core.quotepath=false diff --no-color --no-ext-diff", {
              cwd: projectDir,
              stdio: ["ignore", "pipe", "pipe"],
              maxBuffer: 20 * 1024 * 1024,
            }).toString();
          } catch (e) {
            dbg(`diff error: ${e?.message || e}`);
            await answer("Не удалось получить git diff", true);
            return;
          }
        }
        if (!diff.trim()) {
          await answer("Изменений нет");
          return;
        }
        const LIMIT = 1000000;
        const truncated = diff.length > LIMIT;
        if (truncated) diff = diff.slice(0, LIMIT) + "\n\n... (diff truncated to 1 MB)\n";
        mkdirSync(inboxDir, { recursive: true });
        const tmp = join(inboxDir, `tg-diff-${Date.now()}.patch`);
        try {
          writeFileSync(tmp, diff, "utf8");
          const fields = {
            chat_id: chatId,
            caption: `📄 git diff · ${branch || "HEAD"}${truncated ? " (truncated)" : ""}`,
            reply_parameters: {
              message_id: messageId,
              allow_sending_without_reply: true,
            },
          };
          if (threadId) fields.message_thread_id = threadId;
          const res = await callTgFile("sendDocument", fields, "document", tmp);
          if (!res.ok) {
            dbg(`diff send failed: ${res.description}`);
            await answer("Не удалось отправить дифф");
          } else {
            await answer("Дифф отправлен");
          }
        } finally {
          try {
            unlinkSync(tmp);
          } catch {}
        }
        return;
      }

      if (data === "compact") {
        const sessionID = readJson(messagesFile, {})[`${chatId}|${messageId}`];
        if (!sessionID) {
          await answer("Сессия не найдена");
          return;
        }
        try {
          await ctx.session.compact({ sessionID });
          dbg(`callback compact session=${sessionID}`);
          await answer("Compact запущен");
        } catch (e) {
          dbg(`compact error session=${sessionID}: ${e?.message || e}`);
          await answer("Не удалось запустить compact");
        }
        return;
      }

      if (data === "log") {
        let tail = "";
        try {
          tail = readFileSync(debugFile, "utf8").slice(-2500);
        } catch {}
        if (!tail.trim()) {
          await answer("Лог пуст");
          return;
        }
        const res = await callTg("sendMessage", {
          chat_id: chatId,
          ...threadField,
          parse_mode: "HTML",
          text: `🧾 <b>Последние записи лога</b>\n<pre>${esc(tail)}</pre>`,
          reply_parameters: {
            message_id: messageId,
            allow_sending_without_reply: true,
          },
        });
        await answer(res.ok ? "Лог отправлен" : "Не удалось отправить лог");
        return;
      }

      if (data === "stop" || data === "continue") {
        const sessionID = readJson(messagesFile, {})[`${chatId}|${messageId}`];
        if (!sessionID) {
          await answer("Сессия не найдена (сообщение старое?)");
          return;
        }

        if (data === "stop") {
          try {
            const r = await ctx.session.interrupt({ sessionID, resume: false });
            const res = r?.data || r;
            const interrupted = res?.interrupted;
            dbg(`callback stop session=${sessionID} interrupted=${interrupted}`);
            if (interrupted === false) {
              await answer("Агент уже не выполняется");
              await callTg("editMessageReplyMarkup", {
                chat_id: chatId,
                message_id: messageId,
                reply_markup: { inline_keyboard: [] },
              });
              return;
            }
            await callTg("editMessageReplyMarkup", {
              chat_id: chatId,
              message_id: messageId,
              reply_markup: { inline_keyboard: [] },
            });
            await answer("Останавливаю…");
          } catch (e) {
            dbg(`stop error session=${sessionID}: ${e?.message || e}`);
            await answer("Не удалось остановить");
          }
          return;
        }

        // continue: пишем «Продолжай» в ту же сессию
        const sInfo = await getSessionInfo(sessionID);
        if (!sInfo?.id) {
          await answer("Сессия недоступна");
          return;
        }
        const ack = await callTg("sendMessage", {
          chat_id: chatId,
          ...threadField,
          parse_mode: "HTML",
          text: "⏳ <b>Продолжаю…</b>",
          reply_markup: STOP_KEYBOARD,
          reply_parameters: {
            message_id: messageId,
            allow_sending_without_reply: true,
          },
        });
        if (ack.ok) {
          saveMessage(chatId, ack.result?.message_id, sessionID);
          saveAck(sessionID, chatId, ack.result?.message_id);
        }
        try {
          await ctx.session.prompt({ sessionID, text: "Продолжай" });
          await answer("Продолжаю…");
        } catch (e) {
          dbg(`continue error session=${sessionID}: ${e?.message || e}`);
          await answer("Не удалось продолжить", true);
        }
        return;
      }

      await answer();
    };

    // Входящие промты из Telegram: reply на сообщение бота — продолжаем ту сессию,
    // обычное сообщение в топике — новая сессия в проекте этого топика.
    const handleUpdate = async (update) => {
      if (update.callback_query) {
        await handleCallback(update.callback_query);
        return;
      }
      const msg = update.message;
      if (!msg || msg.from?.is_bot) return;
      const chatId = String(msg.chat?.id ?? "");
      if (!chatIds.includes(chatId)) return;
      if (!allowedUserIds.includes(String(msg.from?.id ?? ""))) {
        dbg(`ignored message from user=${msg.from?.id}`);
        return;
      }

      let text = (msg.text || msg.caption || "").trim();
      if (text.startsWith("/")) {
        if (/^\/ask(@\w+)?\s+/i.test(text)) {
          text = text.replace(/^\/ask(@\w+)?\s+/i, "").trim();
        } else {
          return;
        }
      }

      const threadId = msg.message_thread_id;
      const threadField = threadId ? { message_thread_id: threadId } : {};

      const downloads = [];
      if (Array.isArray(msg.photo) && msg.photo.length) {
        const p = msg.photo[msg.photo.length - 1];
        downloads.push({ fileId: p.file_id, name: `photo_${msg.message_id}.jpg`, kind: "photo" });
      } else if (msg.document) {
        if ((msg.document.file_size || 0) > 20 * 1024 * 1024) {
          await callTg("sendMessage", {
            chat_id: chatId,
            ...threadField,
            text: "⚠️ Файл больше 20 МБ — Telegram не даст боту его скачать.",
          });
          return;
        }
        downloads.push({
          fileId: msg.document.file_id,
          name: msg.document.file_name || `file_${msg.message_id}`,
          kind: "document",
          mime: msg.document.mime_type,
        });
      } else if (msg.voice || msg.audio) {
        if (!voiceEnabled) {
          await callTg("sendMessage", {
            chat_id: chatId,
            ...threadField,
            text: "⚠️ Голосовые сообщения отключены (TG_VOICE_ENABLED=0).",
          });
          return;
        }
        const v = msg.voice || msg.audio;
        downloads.push({
          fileId: v.file_id,
          name: `voice_${msg.message_id}.ogg`,
          kind: "voice",
          mime: v.mime_type,
        });
      }

      if (!text && downloads.length === 0) return;

      if (downloads.some((d) => d.kind === "voice") && !sttUrl) {
        await callTg("sendMessage", {
          chat_id: chatId,
          ...threadField,
          text: "⚠️ Голосовые не настроены: добавь TG_STT_URL и TG_STT_API_KEY в tg-bridge.env.",
        });
        return;
      }

      if (downloads.some((d) => d.kind === "voice")) {
        await ensureSttServer().catch((e) => dbg(`stt autostart failed: ${e?.message || e}`));
      }

      const incomingFiles = [];
      for (const d of downloads) {
        const f = await downloadTelegramFile(d.fileId, d.name);
        if (f.error) {
          dbg(`download failed ${d.name}: ${f.error}`);
          await callTg("sendMessage", {
            chat_id: chatId,
            ...threadField,
            text: `⚠️ Не удалось скачать файл: ${f.error}`,
          });
          return;
        }
        if (d.kind === "voice") {
          const t = await transcribeFile(f.path, d.mime);
          if (t.error) {
            dbg(`stt failed: ${t.error}`);
            await callTg("sendMessage", {
              chat_id: chatId,
              ...threadField,
              text: `⚠️ Не удалось распознать голосовое: ${t.error}`,
            });
            return;
          }
          text = text ? `${text}\n${t.text}` : t.text;
        } else {
          incomingFiles.push({ uri: pathToFileURL(f.path).href, name: f.name });
        }
      }

      const titleSource = (text || msg.document?.file_name || "Вложение").replace(/\s+/g, " ");
      if (!text && incomingFiles.length) text = "Посмотри вложение.";

      let sessionID;

      const replyId = msg.reply_to_message?.message_id;
      if (replyId) {
        const mapped = readJson(messagesFile, {})[`${chatId}|${replyId}`];
        if (mapped) {
          try {
            const r = await ctx.session.get({ sessionID: mapped });
            const s = r?.data || r;
            if (s?.id) sessionID = mapped;
          } catch {}
        }
      }

      if (!sessionID) {
        const topics = readTopics();
        let projectDir = "";
        for (const [k, v] of Object.entries(topics)) {
          const sep = k.indexOf("|");
          if (sep > 0 && k.slice(0, sep) === chatId && v === threadId) {
            const key = k.slice(sep + 1);
            projectDir = readJson(projectsFile, {})[key] || key;
            break;
          }
        }
        if (!projectDir) {
          dbg(`no project for chat=${chatId} thread=${threadId}`);
          await callTg("sendMessage", {
            chat_id: chatId,
            ...threadField,
            text: "⚠️ Этот топик не привязан к проекту — напиши в топик проекта.",
          });
          return;
        }
        try {
          const created = await ctx.session.create({
            title: titleSource.slice(0, 60) || "Вложение",
            location: { directory: projectDir },
          });
          const info = created?.data || created;
          sessionID = info?.id;
        } catch (e) {
          dbg(`create session error: ${e?.message || e}`);
        }
        if (!sessionID) {
          await callTg("sendMessage", {
            chat_id: chatId,
            ...threadField,
            text: "⚠️ Не удалось создать сессию для этого топика.",
          });
          return;
        }
      }

      savePromptOrigin(sessionID, chatId, msg.message_id, text);
      const ack = await callTg("sendMessage", {
        chat_id: chatId,
        ...threadField,
        parse_mode: "HTML",
        reply_markup: STOP_KEYBOARD,
        text: `⏳ <b>Принял:</b> ${esc(text.replace(/\s+/g, " ").slice(0, 200))}${incomingFiles.length ? ` (+${incomingFiles.length} 📎)` : ""}`,
      });
      if (ack.ok) {
        saveMessage(chatId, ack.result?.message_id, sessionID);
        saveAck(sessionID, chatId, ack.result?.message_id);
      }
      dbg(`prompt session=${sessionID} chat=${chatId} thread=${threadId || "-"} files=${incomingFiles.length}`);

      try {
        await ctx.session.prompt({
          sessionID,
          text,
          ...(incomingFiles.length ? { files: incomingFiles } : {}),
        });
      } catch (e) {
        dbg(`prompt error session=${sessionID}: ${e?.message || e}`);
        await callTg("sendMessage", {
          chat_id: chatId,
          ...threadField,
          text: `⚠️ Не удалось отправить промт: ${e?.message || e}`,
        });
      }
    };

    if (allowedUserIds.length > 0) {
      const owner = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      (async () => {
        try {
          let offset = Number(readJson(offsetFile, 0)) || 0;
          while (!controller.signal.aborted) {
            if (!freshLock(owner) && !acquireLock(owner)) {
              await sleep(15000);
              continue;
            }
            const res = await callTg(
              "getUpdates",
              { offset, timeout: 25, allowed_updates: ["message", "callback_query"] },
              controller.signal
            );
            if (!res.ok) {
              if (controller.signal.aborted) break;
              dbg(`poll error: ${res.description}`);
              await sleep(5000);
              continue;
            }
            for (const update of res.result || []) {
              offset = update.update_id + 1;
              try {
                writeFileSync(offsetFile, JSON.stringify(offset));
              } catch {}
              try {
                await handleUpdate(update);
              } catch (e) {
                dbg(`update error: ${e?.message || e}`);
                console.error(`[tg-bridge] update: ${e?.message || e}`);
              }
            }
          }
        } catch (e) {
          if (!controller.signal.aborted) {
            dbg(`poll loop error: ${e?.message || e}`);
            console.error(`[tg-bridge] poll loop: ${e?.message || e}`);
          }
        } finally {
          releaseLock(owner);
        }
      })();
    } else {
      dbg("incoming prompts disabled: TG_ALLOWED_USER_IDS is empty");
    }

    // Функция очистки при выгрузке плагина
    return () => controller.abort();
  },
};

// reload

// reload 1797543676531

// reload 1797543717442
