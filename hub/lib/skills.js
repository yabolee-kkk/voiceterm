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

/**
 * 极简 YAML frontmatter 解析：支持标量、行内数组 [a, b]、块列表（- x）、
 * 以及块标量（`description: >` 折叠 / `|` 保留换行）—— 后者是 wiki 那批技能在用的写法，
 * 不支持的话 description 会变成字符串 ">"，手机端就显示一个尖括号。
 */
function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^\s/.test(line)) continue;                  // 上一轮已经消费掉的续行
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();

    // 块标量：> 折叠成一行，| 保留换行
    const block = /^([>|])[+-]?$/.exec(val);
    if (block) {
      const buf = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const nxt = lines[j];
        if (!nxt.trim()) { buf.push(''); continue; }
        if (!/^\s/.test(nxt)) break;                 // 回到顶格 = 下一个键
        buf.push(nxt.replace(/^\s{1,4}/, ''));
      }
      i = j - 1;
      meta[key] = block[1] === '>' ? buf.join(' ').replace(/\s+/g, ' ').trim() : buf.join('\n').trim();
      continue;
    }

    if (val === '') {                                  // 可能是块列表
      const buf = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const item = /^\s*-\s+(.+)$/.exec(lines[j]);
        if (!item) break;
        buf.push(unquote(item[1]));
      }
      if (buf.length) { meta[key] = buf; i = j - 1; } else { meta[key] = ''; }
      continue;
    }

    if (val.startsWith('[') && val.endsWith(']')) {
      meta[key] = val.slice(1, -1).split(',').map((x) => unquote(x)).filter(Boolean);
    } else {
      meta[key] = unquote(val);
    }
  }
  return { meta, body: text.slice(m[0].length) };
}

function walk(dir, out, depth = 0, seen = new Set()) {
  if (depth > 4) return out;
  let real;
  try { real = fs.realpathSync(dir); } catch { return out; }
  if (seen.has(real)) return out;   // 防符号链接成环
  seen.add(real);
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.name.startsWith('.') && depth === 0) continue;
    if (e.name.startsWith('.')) continue;
    // 符号链接技能目录（如 ~/.hermes/skills/wiki-query -> ~/tools/obsidian-wiki/.skills/wiki-query）
    // 必须跟进去，否则它们在手机上根本看不见
    let isDir = e.isDirectory();
    if (!isDir && e.isSymbolicLink()) {
      try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; }
    }
    if (isDir) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(full, out, depth + 1, seen);
    } else if (e.isFile() && e.name === 'SKILL.md') {
      out.push(full);
    }
  }
  return out;
}

const CJK = /[\u4e00-\u9fa5]/;

/**
 * 从正文里推一个中文简介（技能描述历史原因都是英文的，手机上读起来费劲）。
 * 顺序：一级标题 → 前几行里第一句带中文的话 → 空。
 * 之所以不用机器翻译：离线、零依赖、且标题本身通常就是最准的一句话概括。
 */
function deriveZh(body) {
  const lines = body.split(/\r?\n/);
  let heading = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const h = /^#{1,2}\s+(.+)$/.exec(line);
    if (h) {
      const t = h[1].replace(/\s*[（(].*?[)）]\s*$/, '').trim();
      if (CJK.test(t) && t.length >= 4) {
        heading = t;
        break;
      }
    }
  }
  if (heading) return heading.slice(0, 60);
  // 标题不是中文的（不少技能是英文标题 + 中文正文），取正文第一句带中文的
  for (const raw of lines.slice(0, 40)) {
    const line = raw.trim().replace(/^[-*·]\s*/, '');
    if (!line || line.startsWith('#') || line.startsWith('---')) continue;
    if (!CJK.test(line)) continue;
    const sent = line.split(/[。！？!?]/)[0].trim();
    if (sent.length >= 4) return sent.slice(0, 60);
  }
  return '';
}

function readOne(file) {
  let st, text;
  try {
    st = fs.statSync(file);
    text = fs.readFileSync(file, 'utf8');
  } catch { return null; }
  const { meta, body } = parseFrontmatter(text);
  const rel = path.relative(ROOT, file).replace(/\/SKILL\.md$/, '');
  const folder = path.basename(path.dirname(file));
  const tags = Array.isArray(meta.tags) ? meta.tags : (meta.tags ? [String(meta.tags)] : []);
  return {
    id: rel,
    name: String(meta.name || folder),
    description: String(meta.description || ''),
    // 手机端优先显示这句；没有就回落到英文 description
    descriptionZh: String(meta.description_zh || deriveZh(body) || ''),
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
