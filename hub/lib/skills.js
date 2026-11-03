'use strict';
/**
 * 技能索引（Grok Bot 的 Skill 概念，最小实现）
 *
 * 数据源只有一个：Hermes 的技能目录 ~/.hermes/skills/**\/SKILL.md
 * 不复制、不缓存正文到别处 —— SKILL.md 是唯一权威，改了立刻生效（列表缓存 60s）。
 *
 * 为什么要有这个文件：
 *   以前技能只活在 Hermes 那一侧，hub 完全不知道它存在，手机上更引用不到。
 *   现在 hub 负责「列出技能」和「把技能正文拼进给 agent 的 prompt」两件事，
 *   这样手机上打一个 / 就能让 codex 按既有流程干活，不用每次重新描述。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = process.env.SKILLS_ROOT || path.join(os.homedir(), '.hermes', 'skills');
const MAX_INJECT = Number(process.env.SKILL_INJECT_BYTES || 8192); // 单个技能上限，超了截断
const CACHE_MS = 60000;
const SKIP_DIRS = new Set(['node_modules', '.git', '.archive', 'assets', 'templates', 'scripts', 'references']);

let cache = { at: 0, list: null };

function unquote(v) {
  v = String(v || '').trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

/** 极简 YAML frontmatter 解析：只取标量，够 SKILL.md 用（不引第三方依赖） */
function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  const lines = m[1].split(/\r?\n/);
  let pendingList = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    // tags: [a, b]  或  tags:\n  - a\n  - b
    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listItem && pendingList) {
      meta[pendingList].push(unquote(listItem[1]));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (val === '') { // 可能是块列表
      pendingList = key;
      meta[key] = [];
      continue;
    }
    pendingList = null;
    if (val.startsWith('[') && val.endsWith(']')) {
      meta[key] = val.slice(1, -1).split(',').map((s) => unquote(s)).filter(Boolean);
    } else {
      meta[key] = unquote(val);
    }
  }
  return { meta, body: text.slice(m[0].length) };
}

function walk(dir, out, depth = 0) {
  if (depth > 4) return out;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      walk(full, out, depth + 1);
    } else if (e.isFile() && e.name === 'SKILL.md') {
      out.push(full);
    }
  }
  return out;
}

function readOne(file) {
  let st, text;
  try {
    st = fs.statSync(file);
    text = fs.readFileSync(file, 'utf8');
  } catch { return null; }
  const { meta } = parseFrontmatter(text);
  const rel = path.relative(ROOT, file).replace(/\/SKILL\.md$/, '');
  const folder = path.basename(path.dirname(file));
  const tags = Array.isArray(meta.tags) ? meta.tags : (meta.tags ? [String(meta.tags)] : []);
  return {
    id: rel,
    name: String(meta.name || folder),
    description: String(meta.description || ''),
    tags,
    mtime: st.mtimeMs,
    size: st.size,
    // 草稿（P1-2 录制生成）会落在这里，手机端可以标灰
    draft: /(^|\/)draft-/.test(rel),
  };
}

function list(force = false) {
  const now = Date.now();
  if (!force && cache.list && now - cache.at < CACHE_MS) return cache.list;
  const files = walk(ROOT, []);
  const items = files.map(readOne).filter(Boolean);
  items.sort((a, b) => (a.draft === b.draft ? b.mtime - a.mtime : (a.draft ? 1 : -1)));
  cache = { at: now, list: items };
  return items;
}

/** id 允许带斜杠（devops/v2rayn-xray-operations），必须落在 ROOT 内 */
function get(id) {
  const clean = String(id || '').replace(/\.\./g, '').replace(/^\/+/, '');
  const file = path.join(ROOT, clean, 'SKILL.md');
  if (!file.startsWith(ROOT)) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const { meta, body } = parseFrontmatter(text);
  return { id: clean, meta, body, bytes: Buffer.byteLength(body, 'utf8') };
}

/**
 * 把选中的技能拼成一段前缀。
 * 超过 MAX_INJECT 的正文截断并留标记 —— 宁可少喂，不要悄悄把上下文吃光。
 */
/** 按字节截断（中文 3 字节/字，不能直接 slice 字符数） */
function cutBytes(s, maxBytes) {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return { text: s, cut: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--; // 不切在多字节中间
  return { text: buf.subarray(0, end).toString('utf8'), cut: true };
}

function inject(ids) {
  const wanted = (Array.isArray(ids) ? ids : []).map(String).filter(Boolean).slice(0, 3);
  if (!wanted.length) return { text: '', used: [], bytes: 0, truncated: [] };
  const used = [];
  const truncated = [];
  const parts = [];
  for (const id of wanted) {
    const s = get(id);
    if (!s) continue;
    let body = s.body.trim();
    const cut = cutBytes(body, MAX_INJECT);
    if (cut.cut) {
      body = cut.text + '\n\n…（技能正文过长，已截断）';
      truncated.push(id);
    }
    parts.push(`[SKILL ${s.meta.name || id}]\n${body}\n[/SKILL]`);
    used.push(id);
  }
  if (!parts.length) return { text: '', used: [], bytes: 0, truncated: [] };
  const text = parts.join('\n\n') + '\n\n';
  return { text, used, bytes: Buffer.byteLength(text, 'utf8'), truncated };
}

module.exports = { ROOT, list, get, inject, parseFrontmatter, MAX_INJECT };
