// 论文研读台 - Electron 主进程
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, 'data');
const LIB_FILE = path.join(DATA_DIR, 'library.json');
const TERMS_FILE = path.join(DATA_DIR, 'terms.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const PROGRESS_FILE = path.join(DATA_DIR, 'study-progress.json');
const ROUTE_FILE = path.join(DATA_DIR, 'route.json');
const ANN_FILE = path.join(DATA_DIR, 'annotations.json');
// 工作空间：一个论文文件夹 = 一个空间，路线 / 进度 / 批注各自独立
const WORKSPACE_FILE = path.join(DATA_DIR, 'workspace.json');
const SPACES_DIR = path.join(DATA_DIR, 'spaces');
const DEFAULT_CONFIG = {
  apiKey: '',
  provider: 'deepseek',       // 服务商预设标识，见 PROVIDER_PRESETS
  protocol: 'openai',         // openai | anthropic | gemini
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  temperature: 0.3,
  paperDirs: [],
  setupDone: false,
  // 导师资料：新建工作空间时作为该空间的默认画像，用于个性化定制学习路线
  mentorName: '',
  mentorField: '',
  mentorNote: ''
};

function emptyProfile() {
  return { mentorName: '', mentorField: '', mentorNote: '' };
}
function normalizeProfile(obj) {
  const o = obj || {};
  return {
    mentorName: String(o.mentorName || '').trim().slice(0, 60),
    mentorField: String(o.mentorField || '').trim().slice(0, 200),
    mentorNote: String(o.mentorNote || '').trim().slice(0, 600)
  };
}
function profileSignature(obj) {
  const p = normalizeProfile(obj);
  return p.mentorName + '\u0001' + p.mentorField + '\u0001' + p.mentorNote;
}

let mainWindow = null;

/* ---------------- 数据文件 ---------------- */

function ensureData() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(LIB_FILE)) fs.writeFileSync(LIB_FILE, JSON.stringify({ papers: [] }, null, 2), 'utf8');
  if (!fs.existsSync(TERMS_FILE)) fs.writeFileSync(TERMS_FILE, JSON.stringify({}, null, 2), 'utf8');
  if (!fs.existsSync(CONFIG_FILE)) fs.writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
  if (!fs.existsSync(PROGRESS_FILE)) fs.writeFileSync(PROGRESS_FILE, JSON.stringify({ read: [] }, null, 2), 'utf8');
  if (!fs.existsSync(ROUTE_FILE)) fs.writeFileSync(ROUTE_FILE, JSON.stringify({ updatedAt: 0, roots: [], total: 0, groups: [] }, null, 2), 'utf8');
  if (!fs.existsSync(ANN_FILE)) fs.writeFileSync(ANN_FILE, JSON.stringify({}, null, 2), 'utf8');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function paperKeyOf(filePath) {
  return crypto.createHash('md5').update(filePath).digest('hex').slice(0, 12);
}

/* ---------------- 工作空间 ---------------- */

function spaceIdOf(dir) {
  return 'ws-' + crypto.createHash('md5')
    .update(normSlash(path.resolve(String(dir || ''))).toLowerCase()).digest('hex').slice(0, 10);
}
function spaceDir(id) { return path.join(SPACES_DIR, String(id || '')); }
function spaceFile(id, name) { return path.join(spaceDir(id), name); }
function readSpaceJson(id, name, fallback) { return readJson(spaceFile(id, name), fallback); }
function writeSpaceJson(id, name, data) {
  const dir = spaceDir(id);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeJson(spaceFile(id, name), data);
}
function readWorkspace() {
  return readJson(WORKSPACE_FILE, { active: '', list: [] });
}
function writeWorkspace(ws) {
  writeJson(WORKSPACE_FILE, {
    active: String(ws.active || ''),
    list: Array.isArray(ws.list) ? ws.list : []
  });
}
function activeSpace() {
  const ws = readWorkspace();
  return ws.list.find((s) => s.id === ws.active) || null;
}

// 首次升级：把旧的全局路线 / 进度 / 批注迁入每个论文文件夹对应的工作空间
function migrateWorkspaceIfNeeded() {
  const ws = readWorkspace();
  if (ws.list.length || ws.migrated) return;
  const cfg = readJson(CONFIG_FILE, {});
  const dirs = (cfg.paperDirs || []).filter(Boolean);
  const legacyRoute = readJson(ROUTE_FILE, null);
  const legacyProgress = readJson(PROGRESS_FILE, null);
  const legacyAnn = readJson(ANN_FILE, null);
  const list = [];
  dirs.forEach((raw, i) => {
    const dir = path.resolve(String(raw).replace(/^["']|["']$/g, '').trim());
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
    const id = spaceIdOf(dir);
    if (list.some((s) => s.id === id)) return;
    list.push({
      id: id, name: path.basename(dir), dir: normSlash(dir),
      createdAt: Date.now() + i, updatedAt: 0
    });
    const only = list.length === 1;
    writeSpaceJson(id, 'route.json', only && legacyRoute ? legacyRoute
      : { updatedAt: 0, roots: [dir], total: 0, groups: [] });
    writeSpaceJson(id, 'progress.json', only && legacyProgress ? legacyProgress : { read: [] });
    writeSpaceJson(id, 'annotations.json', only && legacyAnn ? legacyAnn : {});
  });
  writeWorkspace({ active: list.length ? list[0].id : '', list: list });
}

/* ---------------- 通用学习路线：扫描论文文件夹 ---------------- */

function normSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

// 兼容旧版内置学习路线：把旧条目的 key 映射到文件名，升级后已读标记不丢。
function legacyKeyByFile() {
  try {
    const file = path.join(__dirname, 'study-plan.js');
    if (!fs.existsSync(file)) return {};
    const vm = require('vm');
    const box = { window: {} };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), box, { timeout: 2000 });
    const map = {};
    (box.window.STUDY_PLAN || []).forEach((stage) => {
      (stage.items || []).forEach((it) => {
        const file = it.pdf || it.name;
        if (file && it.key) map[normSlash(file).toLowerCase()] = it.key;
      });
    });
    return map;
  } catch (_) {
    return {};
  }
}

function scanRoute(dirs, opts) {
  const options = opts || {};
  const routeFile = options.routeFile || ROUTE_FILE;
  const progressFile = options.progressFile || PROGRESS_FILE;
  const found = [];
  const seen = new Set();
  (dirs || []).forEach((raw) => {
    if (!raw) return;
    const root = path.resolve(String(raw).replace(/^["']|["']$/g, '').trim());
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return;
    const rootName = path.basename(root);
    const queue = [{ dir: root, depth: 0 }];
    while (queue.length) {
      const cur = queue.shift();
      if (cur.depth > 4) continue;
      let entries = [];
      try { entries = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch (_) { continue; }
      entries.forEach((e) => {
        const full = path.join(cur.dir, e.name);
        if (e.isDirectory()) {
          if (!e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== 'data') {
            queue.push({ dir: full, depth: cur.depth + 1 });
          }
          return;
        }
        if (!e.isFile() || !/\.pdf$/i.test(e.name)) return;
        const abs = path.resolve(full);
        if (seen.has(abs.toLowerCase())) return;
        seen.add(abs.toLowerCase());
        const rel = normSlash(path.relative(root, abs));
        const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
        let stat = {};
        try { stat = fs.statSync(abs); } catch (_) {}
        found.push({
          key: rootName + '/' + rel,
          file: e.name,
          rel: rel,
          path: abs,
          groupKey: rootName + '|' + parent,
          groupName: parent ? rootName + ' / ' + parent.split('/').join(' / ') : rootName,
          size: stat.size || 0,
          mtime: stat.mtimeMs || 0
        });
      });
    }
  });

  const map = new Map();
  found.forEach((f) => {
    if (!map.has(f.groupKey)) map.set(f.groupKey, { key: f.groupKey, name: f.groupName, items: [] });
    map.get(f.groupKey).items.push({
      key: f.key,
      name: f.file.replace(/\.pdf$/i, ''),
      file: f.file,
      path: f.path,
      rel: f.rel,
      size: f.size,
      mtime: f.mtime
    });
  });
  const groups = Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  groups.forEach((g) => g.items.sort((a, b) => a.name.localeCompare(b.name, 'zh')));

  // 已读记录按稳定键（根目录名 + 相对路径）保留；增删文件不影响其他条目。
  // 首次从旧版升级时，用文件名把旧 key 迁移成新 key。
  const legacy = legacyKeyByFile();
  const progress = readJson(progressFile, { read: [] });
  const read = new Set((progress.read || []).map(String));
  let migrated = 0;
  groups.forEach((g) => g.items.forEach((it) => {
    const oldKey = legacy[it.file.toLowerCase()];
    if (oldKey && read.has(oldKey) && !read.has(it.key)) { read.add(it.key); migrated++; }
  }));
  const merged = Array.from(read);
  const route = { updatedAt: Date.now(), roots: (dirs || []).slice(), total: found.length, groups };
  writeJson(routeFile, route);
  if (migrated) writeJson(progressFile, { read: merged });
  return { route, read: merged, migrated };
}

/* ---------------- AI 学习路线规划 ---------------- */

function routeFingerprint(groups, profileSig) {
  const keys = [];
  (groups || []).forEach((g) => (g.items || []).forEach((it) => keys.push(it.key)));
  // 导师资料变化也视为路线需要重新定制，避免改了方向却一直沿用旧规划
  return crypto.createHash('md5')
    .update(keys.sort().join('|') + '\u0002' + String(profileSig || ''))
    .digest('hex').slice(0, 12);
}

async function extractPdfBrief(filePath, maxChars) {
  try {
    const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
    const buf = fs.readFileSync(filePath);
    const pdf = await pdfjs.getDocument({
      data: new Uint8Array(buf),
      cMapUrl: path.join(__dirname, 'node_modules', 'pdfjs-dist', 'cmaps') + '/',
      cMapPacked: true,
      standardFontDataUrl: path.join(__dirname, 'node_modules', 'pdfjs-dist', 'standard_fonts') + '/'
    }).promise;
    const page = await pdf.getPage(1);
    const tc = await page.getTextContent();
    const text = tc.items.map((i) => i.str || '').join(' ').replace(/\s+/g, ' ').trim();
    if (pdf.destroy) await pdf.destroy();
    return text.slice(0, maxChars || 300);
  } catch (_) {
    return '';
  }
}

function aiRoutePrompt(profile) {
  const p = normalizeProfile(profile);
  let s = '你是一位研究生导师，正在为学生规划一批论文的研读路线。\n' +
    '输入是一份论文清单（编号、key、文件名、相对路径、可选的首页摘要）。\n' +
    '请按“由浅入深、可执行”的原则，把这些论文组织成若干学习阶段。\n';
  const hasMentor = p.mentorName || p.mentorField || p.mentorNote;
  if (hasMentor) {
    s += '\n【学生与导师背景 · 必须据此个性化定制路线】\n';
    if (p.mentorName) s += '导师姓名：' + p.mentorName + '。\n';
    if (p.mentorField) s += '导师研究方向：' + p.mentorField + '。\n';
    if (p.mentorNote) s += '学生补充的个性化要求：' + p.mentorNote + '。\n';
    s += '要求：阶段划分、先后顺序、阶段目标与推荐理由都要贴合上述研究方向和学生的具体目标；' +
      '与导师方向最相关的论文应优先安排，阶段命名体现该方向的知识脉络。若清单中有偏离该方向的论文，' +
      '仍须全部纳入，但可在理由里说明它作为补充或对比阅读的价值。\n';
  }
  s += '严格只输出 JSON，不要输出解释文字，不要 markdown 代码块。格式：\n' +
    '{\n' +
    '  "stages": [\n' +
    '    { "name": "阶段名", "goal": "本阶段一句话目标", "keys": ["key1", "key2"] }\n' +
    '  ],\n' +
    '  "reasons": { "key1": "一句话说明为什么此时读它" }\n' +
    '}\n' +
    '规则：\n' +
    '1. 每个输入 key 必须且只能出现一次，不能遗漏、不能编造。\n' +
    '2. 阶段按研读先后排序；阶段内的 keys 也按先后排序。\n' +
    '3. 阶段数 1~6；论文很少时合并为 1~2 个阶段。\n' +
    '4. 阶段名用简短中文，体现主题或层次。\n' +
    '5. reasons 只给关键论文即可，没给的留空。';
  return s;
}

function parseAiRoute(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch (_) {
    return null;
  }
}

function buildAiGroups(baseGroups, plan) {
  const itemMap = new Map();
  (baseGroups || []).forEach((g) => (g.items || []).forEach((it) => itemMap.set(it.key, it)));
  const inputKeys = new Set(itemMap.keys());
  const used = new Set();
  const reasons = (plan && plan.reasons && typeof plan.reasons === 'object') ? plan.reasons : {};
  const stages = (plan && Array.isArray(plan.stages)) ? plan.stages : [];
  const groups = [];

  stages.forEach((st) => {
    if (!st || typeof st !== 'object') return;
    const items = [];
    (Array.isArray(st.keys) ? st.keys : []).forEach((k) => {
      const key = String(k || '');
      if (!inputKeys.has(key) || used.has(key)) return;
      used.add(key);
      const item = Object.assign({}, itemMap.get(key));
      if (reasons[key]) item.reason = String(reasons[key]).slice(0, 200);
      items.push(item);
    });
    if (!items.length) return;
    groups.push({
      key: 'ai|' + (String(st.name || '阶段').trim() || '阶段') + '|' + groups.length,
      name: String(st.name || '阶段').trim().slice(0, 40),
      goal: String(st.goal || '').trim().slice(0, 240),
      items: items
    });
  });

  // 补齐 AI 漏掉的论文，避免“检索到了但路线里没有”
  const missing = Array.from(inputKeys).filter((k) => !used.has(k)).sort();
  if (missing.length) {
    groups.push({
      key: 'ai|其他|' + groups.length,
      name: '其他',
      goal: '尚未归入前面阶段的论文',
      items: missing.map((k) => Object.assign({}, itemMap.get(k)))
    });
  }
  return groups;
}

async function planRoute(dirs, opts) {
  const options = opts || {};
  const routeFile = options.routeFile || ROUTE_FILE;
  const progressFile = options.progressFile || PROGRESS_FILE;
  // 必须在 scanRoute 之前读取：scanRoute 会把路线文件重写为不含 ai 的基础路线
  const prev = readJson(routeFile, {});
  const base = scanRoute(dirs, { routeFile: routeFile, progressFile: progressFile });
  const cfg = Object.assign({}, DEFAULT_CONFIG, readJson(CONFIG_FILE, {}));
  const profile = normalizeProfile({
    mentorName: cfg.mentorName,
    mentorField: cfg.mentorField,
    mentorNote: cfg.mentorNote
  });
  const fp = routeFingerprint(base.route.groups, profileSignature(profile));

  // 同一批论文、同一套导师资料直接沿用已保存的 AI 路线，不重复调用接口
  if (!options.force && prev.ai && prev.ai.fingerprint === fp &&
      Array.isArray(prev.ai.groups) && prev.ai.groups.length) {
    const ai = Object.assign({}, prev.ai, { profile: profile });
    const route = Object.assign({}, base.route, { ai: ai, groups: ai.groups });
    writeJson(routeFile, route);
    return { route: route, read: base.read, migrated: base.migrated, reused: true };
  }

  const allItems = [];
  (base.route.groups || []).forEach((g) => (g.items || []).forEach((it) => allItems.push(it)));
  if (!allItems.length) {
    return { route: base.route, read: base.read, migrated: base.migrated, error: '没有检索到 PDF' };
  }

  const config = cfg;
  if (!config.apiKey) {
    return { route: base.route, read: base.read, migrated: base.migrated, error: '还没有配置接口密钥，无法自动生成学习路线' };
  }

  try {
    // 提取首页摘要（限量，避免大批量时过慢）
    const briefs = {};
    const targets = allItems.slice(0, 40);
    const results = await Promise.allSettled(targets.map((it) => extractPdfBrief(it.path, 300)));
    results.forEach((r, i) => { if (r.status === 'fulfilled' && r.value) briefs[targets[i].key] = r.value; });

    const list = allItems.map((it, i) => {
      return (i + 1) + '. key=' + it.key + ' | 文件名=' + it.name + ' | 路径=' + it.rel +
        (briefs[it.key] ? ' | 首页摘要=' + briefs[it.key] : '');
    }).join('\n');

    const background = (profile.mentorName || profile.mentorField || profile.mentorNote)
      ? '\n\n【导师与个性化背景，请据此定制】\n' +
        (profile.mentorName ? '导师：' + profile.mentorName + '\n' : '') +
        (profile.mentorField ? '研究方向：' + profile.mentorField + '\n' : '') +
        (profile.mentorNote ? '个性化要求：' + profile.mentorNote + '\n' : '')
      : '';
    const content = await aiChat(config, [
      { role: 'system', content: aiRoutePrompt(profile) },
      { role: 'user', content: '论文清单（共 ' + allItems.length + ' 篇）：\n' + list + background }
    ], 0.2);
    const plan = parseAiRoute(content);
    if (!plan || !Array.isArray(plan.stages) || !plan.stages.length) throw new Error('AI 未返回有效的路线');
    const groups = buildAiGroups(base.route.groups, plan);
    if (!groups.length) throw new Error('AI 返回的路线没有匹配到论文');

    const ai = { fingerprint: fp, generatedAt: Date.now(), model: config.model, profile: profile, groups: groups };
    const route = Object.assign({}, base.route, { ai: ai, groups: groups });
    writeJson(routeFile, route);
    return { route: route, read: base.read, migrated: base.migrated, generated: true };
  } catch (err) {
    // AI 失败时退回机械分组，保证功能仍可用
    return { route: base.route, read: base.read, migrated: base.migrated, error: err.message || 'AI 规划失败' };
  }
}

/* ---------------- 窗口 ---------------- */

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    title: '论文研读台',
    backgroundColor: '#faf9f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });
  mainWindow.loadFile('index.html');
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.commandLine.appendSwitch('allow-file-access-from-files');

/* ---------------- 中文应用菜单 ---------------- */

function sendMenuAction(action) {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  if (win && win.webContents) win.webContents.send('menu:action', action);
}

function buildMenu() {
  const edit = (name, accelerator, method) => ({
    label: name,
    accelerator: accelerator,
    click: (_, win) => { if (win && win.webContents && win.webContents[method]) win.webContents[method](); }
  });
  return Menu.buildFromTemplate([
    {
      label: '文件',
      submenu: [
        { label: '导入论文 PDF…', accelerator: 'Ctrl+O', click: () => sendMenuAction('import') },
        { label: '导入论文文件夹（新建工作空间）…', accelerator: 'Ctrl+Shift+O', click: () => sendMenuAction('folder') },
        { label: '首次设置向导…', click: () => sendMenuAction('setup') },
        { label: '更新学习路线', accelerator: 'Ctrl+Shift+U', click: () => sendMenuAction('route-update') },
        { type: 'separator' },
        { label: '导出术语表为 Markdown', click: () => sendMenuAction('export-md') },
        { label: '导出术语表为 CSV', click: () => sendMenuAction('export-csv') },
        { label: '导出批注为 Markdown', click: () => sendMenuAction('export-notes') },
        { type: 'separator' },
        { label: '退出', role: 'quit' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        edit('撤销', 'Ctrl+Z', 'undo'),
        edit('重做', 'Ctrl+Y', 'redo'),
        { type: 'separator' },
        edit('剪切', 'Ctrl+X', 'cut'),
        edit('复制', 'Ctrl+C', 'copy'),
        edit('粘贴', 'Ctrl+V', 'paste'),
        edit('全选', 'Ctrl+A', 'selectAll')
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', accelerator: 'Ctrl+R', click: () => sendMenuAction('reload') },
        { type: 'separator' },
        { label: '放大阅读区', accelerator: 'Ctrl+=', click: () => sendMenuAction('zoom-in') },
        { label: '缩小阅读区', accelerator: 'Ctrl+-', click: () => sendMenuAction('zoom-out') },
        { label: '全屏', accelerator: 'F11', click: (_, win) => { if (win) win.setFullScreen(!win.isFullScreen()); } }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', click: (_, win) => { if (win) win.minimize(); } },
        { label: '关闭', accelerator: 'Ctrl+W', click: (_, win) => { if (win) win.close(); } }
      ]
    },
    {
      label: '帮助',
      submenu: [
        { label: '使用说明', click: () => { shell.openPath(path.join(__dirname, '使用说明.md')); } },
        { label: '关于论文研读台', click: () => {
          dialog.showMessageBox(mainWindow, {
            type: 'info',
            title: '关于',
            message: '论文研读台',
            detail: '把学习导航、PDF 阅读与术语解读集中在一个窗口。\n数据保存在本机 data 目录。',
            buttons: ['知道了']
          });
        } }
      ]
    }
  ]);
}

app.whenReady().then(() => {
  ensureData();
  migrateWorkspaceIfNeeded();
  Menu.setApplicationMenu(buildMenu());
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

/* ---------------- IPC：数据 ---------------- */

ipcMain.handle('data:get', async () => {
  const ws = readWorkspace();
  const space = ws.list.find((s) => s.id === ws.active);
  const sid = space ? space.id : '';
  return {
    library: readJson(LIB_FILE, { papers: [] }),
    terms: readJson(TERMS_FILE, {}),
    config: Object.assign({}, DEFAULT_CONFIG, readJson(CONFIG_FILE, {})),
    presets: PROVIDER_PRESETS,
    workspaces: ws.list,
    activeSpace: ws.active,
    progress: sid ? readSpaceJson(sid, 'progress.json', { read: [] })
      : readJson(PROGRESS_FILE, { read: [] }),
    route: sid ? readSpaceJson(sid, 'route.json', { groups: [], roots: [], updatedAt: 0 })
      : readJson(ROUTE_FILE, { groups: [], roots: [], updatedAt: 0 }),
    annotations: sid ? readSpaceJson(sid, 'annotations.json', {})
      : readJson(ANN_FILE, {})
  };
});

ipcMain.handle('config:save', async (_, config) => {
  const old = readJson(CONFIG_FILE, {});
  writeJson(CONFIG_FILE, Object.assign({}, DEFAULT_CONFIG, old, config));
  return true;
});

ipcMain.handle('folder:pick', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择论文文件夹（每个文件夹 = 一个工作空间，可多选）',
    properties: ['openDirectory', 'multiSelections']
  });
  if (result.canceled) return [];
  return result.filePaths;
});

// 路径统一化：用于判断“是不是同一个文件夹”。
// 统一分隔符、去首尾引号/空白、折叠重复斜杠、去结尾斜杠、统一大小写。
function canonDir(raw) {
  return normSlash(path.resolve(String(raw || '').trim().replace(/^["']|["']$/g, '')))
    .replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase();
}

// 新增工作空间：每个文件夹独立一份路线 / 进度 / 批注
ipcMain.handle('workspace:add', async (_, paths) => {
  const ws = readWorkspace();
  let added = 0;
  const duplicates = [];
  const invalid = [];
  const seen = new Set(ws.list.map((s) => canonDir(s.dir)));
  (paths || []).forEach((raw) => {
    const dir = path.resolve(String(raw || '').replace(/^["']|["']$/g, '').trim());
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      invalid.push(String(raw || '').trim());
      return;
    }
    const canon = canonDir(dir);
    if (seen.has(canon)) { duplicates.push(path.basename(dir)); return; }
    seen.add(canon);
    const id = spaceIdOf(dir);
    ws.list.push({
      id: id, name: path.basename(dir), dir: normSlash(dir),
      createdAt: Date.now(), updatedAt: 0
    });
    writeSpaceJson(id, 'route.json', { updatedAt: 0, roots: [normSlash(dir)], total: 0, groups: [] });
    writeSpaceJson(id, 'progress.json', { read: [] });
    writeSpaceJson(id, 'annotations.json', {});
    added++;
  });
  if (added && !ws.active) ws.active = ws.list[ws.list.length - 1].id;
  writeWorkspace(ws);
  // 同步到 config，兼容旧逻辑
  const cfg = readJson(CONFIG_FILE, {});
  cfg.paperDirs = ws.list.map((s) => s.dir);
  writeJson(CONFIG_FILE, Object.assign({}, DEFAULT_CONFIG, cfg));
  return { workspaces: ws.list, active: ws.active, added: added, duplicates: duplicates, invalid: invalid };
});

ipcMain.handle('workspace:switch', async (_, id) => {
  const ws = readWorkspace();
  if (!ws.list.some((s) => s.id === id)) return false;
  ws.active = id;
  writeWorkspace(ws);
  return true;
});

ipcMain.handle('workspace:remove', async (_, id) => {
  const ws = readWorkspace();
  ws.list = ws.list.filter((s) => s.id !== id);
  if (ws.active === id) ws.active = ws.list.length ? ws.list[0].id : '';
  writeWorkspace(ws);
  const cfg = readJson(CONFIG_FILE, {});
  cfg.paperDirs = ws.list.map((s) => s.dir);
  writeJson(CONFIG_FILE, Object.assign({}, DEFAULT_CONFIG, cfg));
  return { workspaces: ws.list, active: ws.active };
});

// 当前空间的路线：扫描与 AI 规划都只作用于该空间
function currentSpaceFiles() {
  const space = activeSpace();
  if (!space) return null;
  return {
    dirs: [space.dir],
    routeFile: spaceFile(space.id, 'route.json'),
    progressFile: spaceFile(space.id, 'progress.json')
  };
}

ipcMain.handle('route:scan', async () => {
  const f = currentSpaceFiles();
  return f ? scanRoute(f.dirs, f) : { route: { groups: [], roots: [], updatedAt: 0 }, read: [], migrated: 0 };
});
ipcMain.handle('route:plan', async (_, opts) => {
  const f = currentSpaceFiles();
  if (!f) return { route: { groups: [], roots: [], updatedAt: 0 }, read: [], error: '还没有工作空间' };
  return planRoute(f.dirs, Object.assign({}, f, opts || {}));
});

ipcMain.handle('annotations:save', async (_, data) => {
  const space = activeSpace();
  if (space) writeSpaceJson(space.id, 'annotations.json', data || {});
  else writeJson(ANN_FILE, data || {});
  return true;
});

ipcMain.handle('terms:save', async (_, terms) => {
  writeJson(TERMS_FILE, terms);
  return true;
});

/* ---------------- IPC：论文库 ---------------- */

ipcMain.handle('paper:pick', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择论文 PDF',
    filters: [{ name: 'PDF 文件', extensions: ['pdf'] }],
    properties: ['openFile', 'multiSelections']
  });
  if (result.canceled) return [];
  const lib = readJson(LIB_FILE, { papers: [] });
  const existing = new Set(lib.papers.map((p) => p.path));
  result.filePaths.forEach((fp) => {
    if (existing.has(fp)) return;
    const stat = fs.statSync(fp);
    lib.papers.push({
      key: paperKeyOf(fp),
      name: path.basename(fp, '.pdf'),
      path: fp,
      size: stat.size,
      addedAt: Date.now(),
      lastOpenAt: 0
    });
  });
  writeJson(LIB_FILE, lib);
  return lib.papers;
});

ipcMain.handle('paper:list', async () => readJson(LIB_FILE, { papers: [] }).papers);

ipcMain.handle('paper:touch', async (_, key) => {
  const lib = readJson(LIB_FILE, { papers: [] });
  const paper = lib.papers.find((p) => p.key === key);
  if (paper) {
    paper.lastOpenAt = Date.now();
    writeJson(LIB_FILE, lib);
  }
  return true;
});

ipcMain.handle('paper:remove', async (_, key) => {
  const lib = readJson(LIB_FILE, { papers: [] });
  lib.papers = lib.papers.filter((p) => p.key !== key);
  writeJson(LIB_FILE, lib);
  const terms = readJson(TERMS_FILE, {});
  delete terms[key];
  writeJson(TERMS_FILE, terms);
  return true;
});

ipcMain.handle('paper:load', async (_, filePath) => {
  try {
    const clean = String(filePath || '').replace(/^["']|["']$/g, '').trim();
    if (!clean) return { ok: false, error: '文件路径为空' };
    if (!fs.existsSync(clean)) return { ok: false, error: '找不到文件：' + clean };
    const st = fs.statSync(clean);
    if (!st.isFile()) return { ok: false, error: '这不是一个文件：' + clean };
    if (!st.size) return { ok: false, error: '文件是空的（0 字节），可能下载未完成或已损坏' };
    const buf = fs.readFileSync(clean);
    // 仅凭扩展名不够，检查 PDF 文件头，避免把损坏/伪装的文件交给 PDF.js
    const head = buf.slice(0, 8).toString('latin1');
    if (head.indexOf('%PDF-') !== 0) {
      return { ok: false, error: '文件不是有效的 PDF（文件头：' + JSON.stringify(head) + '）。若从数据库下载，请确认导出的是原始 PDF 而非网页或加密附件。' };
    }
    return { ok: true, data: new Uint8Array(buf) };
  } catch (err) {
    return { ok: false, error: '读取文件失败：' + (err && err.message ? err.message : String(err)) };
  }
});

ipcMain.handle('paper:openExternal', async (_, filePath) => {
  await shell.openPath(filePath);
  return true;
});

/* ---------------- IPC：学习路线 ---------------- */

ipcMain.handle('progress:save', async (_, read) => {
  const space = activeSpace();
  const data = { read: Array.from(new Set(read || [])) };
  if (space) writeSpaceJson(space.id, 'progress.json', data);
  else writeJson(PROGRESS_FILE, data);
  return true;
});

// 从学习路线打开论文：自动加入论文库，然后由阅读区加载
ipcMain.handle('paper:openPath', async (_, filePath, name) => {
  try {
    if (!fs.existsSync(filePath)) {
      return { ok: false, error: '文件不存在：' + filePath };
    }
    const key = paperKeyOf(filePath);
    const lib = readJson(LIB_FILE, { papers: [] });
    let paper = lib.papers.find((p) => p.key === key);
    if (!paper) {
      paper = {
        key: key,
        name: name || path.basename(filePath, path.extname(filePath)),
        path: filePath,
        size: fs.statSync(filePath).size,
        addedAt: Date.now(),
        lastOpenAt: 0
      };
      lib.papers.push(paper);
      writeJson(LIB_FILE, lib);
    }
    return { ok: true, paper: paper };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('paper:reveal', async (_, filePath) => {
  if (fs.existsSync(filePath)) {
    shell.showItemInFolder(filePath);
  } else {
    await dialog.showMessageBox(mainWindow, {
      type: 'warning', title: '文件不存在', message: '找不到文件：' + filePath, buttons: ['知道了']
    });
  }
  return true;
});

ipcMain.handle('clipboard:write', async (_, text) => {
  clipboard.writeText(String(text || ''));
  return true;
});

/* ---------------- IPC：PDF 目录（由渲染进程解析后缓存） ---------------- */

ipcMain.handle('outline:save', async (_, key, outline) => {
  const lib = readJson(LIB_FILE, { papers: [] });
  const paper = lib.papers.find((p) => p.key === key);
  if (paper) {
    paper.outline = outline;
    writeJson(LIB_FILE, lib);
  }
  return true;
});

/* ---------------- AI ---------------- */

// 服务商预设：protocol 决定请求协议；baseUrl / model 为默认值，用户可改。
// 通过 data:get 下发给前端，供设置与向导的下拉自动填充。
const PROVIDER_PRESETS = [
  { id: 'deepseek',  name: 'DeepSeek',        protocol: 'openai',    baseUrl: 'https://api.deepseek.com',                    model: 'deepseek-chat',            keyUrl: 'https://platform.deepseek.com/api_keys' },
  { id: 'openai',    name: 'OpenAI',          protocol: 'openai',    baseUrl: 'https://api.openai.com/v1',                   model: 'gpt-4o-mini',              keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'qwen',      name: '通义千问（阿里）', protocol: 'openai',    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus',           keyUrl: 'https://bailian.console.aliyun.com/' },
  { id: 'kimi',      name: 'Kimi（月之暗面）', protocol: 'openai',    baseUrl: 'https://api.moonshot.cn/v1',                  model: 'moonshot-v1-8k',           keyUrl: 'https://platform.moonshot.cn/console/api-keys' },
  { id: 'glm',       name: '智谱 GLM',         protocol: 'openai',    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',        model: 'glm-4-flash',              keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys' },
  { id: 'doubao',    name: '豆包（火山方舟）', protocol: 'openai',    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',    model: 'doubao-seed-1-6-flash',    keyUrl: 'https://console.volcengine.com/ark' },
  { id: 'claude',    name: 'Claude（Anthropic）', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1',            model: 'claude-sonnet-4-5',        keyUrl: 'https://console.anthropic.com/settings/keys' },
  { id: 'gemini',    name: 'Google Gemini',   protocol: 'gemini',    baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash',   keyUrl: 'https://aistudio.google.com/app/apikey' },
  { id: 'custom',    name: '自定义 / 兼容接口', protocol: 'openai',   baseUrl: '',                                           model: '',                         keyUrl: '' }
];

function presetOf(id) {
  return PROVIDER_PRESETS.find((p) => p.id === id) || PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];
}

// 根据配置推断协议：兼容老配置（没有 protocol 字段时按 baseUrl 猜）。
function protocolOf(config) {
  const p = String(config.protocol || '');
  if (p === 'anthropic' || p === 'gemini' || p === 'openai') return p;
  const url = String(config.baseUrl || '').toLowerCase();
  if (url.indexOf('anthropic') >= 0) return 'anthropic';
  if (url.indexOf('googleapis') >= 0 || url.indexOf('gemini') >= 0) return 'gemini';
  return 'openai';
}

// 统一的大模型请求：messages 为 [{role:'system'|'user'|'assistant', content:string}]，
// 返回纯文本。不同协议在这里适配端点、鉴权、请求体和响应解析。
async function aiChat(config, messages, temperature, opts) {
  const protocol = protocolOf(config);
  const key = String(config.apiKey || '').trim();
  const model = String(config.model || '').trim();
  const options = opts || {};
  if (!key) throw new Error('还没有配置接口密钥');
  if (!model) throw new Error('还没有配置模型名称');
  const sys = (messages || []).filter((m) => m.role === 'system').map((m) => m.content || '').join('\n');
  const turns = (messages || []).filter((m) => m.role !== 'system');
  const temp = typeof temperature === 'number' ? temperature : 0.3;
  const testMode = !!options.testMode;

  let url, headers, body;
  if (protocol === 'anthropic') {
    url = String(config.baseUrl || 'https://api.anthropic.com/v1').replace(/\/$/, '') + '/messages';
    headers = {
      'Content-Type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01'
    };
    body = {
      model: model,
      max_tokens: testMode ? 16 : 2048,
      temperature: temp,
      messages: turns.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content || '' })),
      system: sys
    };
  } else if (protocol === 'gemini') {
    url = String(config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '') +
      '/models/' + encodeURIComponent(model) + ':generateContent';
    headers = { 'Content-Type': 'application/json', 'x-goog-api-key': key };
    const contents = turns.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content || '' }]
    }));
    body = { contents: contents, generationConfig: { temperature: temp } };
    if (testMode) body.generationConfig.maxOutputTokens = 16;
    if (sys) body.systemInstruction = { parts: [{ text: sys }] };
  } else {
    url = String(config.baseUrl || 'https://api.deepseek.com').replace(/\/$/, '') + '/chat/completions';
    headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key };
    body = {
      model: model,
      messages: messages || [],
      temperature: temp,
      stream: false
    };
    if (testMode) body.max_tokens = 16;
  }

  const resp = await fetch(url, {
    method: 'POST',
    headers: headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(testMode ? 20000 : 60000)
  });
  let data;
  try { data = await resp.json(); } catch (_) { data = null; }
  if (!resp.ok) {
    let detail = '';
    if (data) detail = (data.error && (data.error.message || data.error.message)) || data.error || '';
    if (!detail && data && data.message) detail = data.message;
    throw new Error('接口返回 ' + resp.status + (detail ? '：' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''));
  }
  if (!data) throw new Error('接口返回的不是有效 JSON');

  let text = '';
  if (protocol === 'anthropic') {
    text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('\n');
  } else if (protocol === 'gemini') {
    const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
    text = parts.map((p) => p.text || '').join('');
  } else {
    text = (((data.choices || [])[0] || {}).message || {}).content || '';
  }
  if (!text || !String(text).trim()) throw new Error('接口没有返回内容');
  return String(text).trim();
}

/* ---------------- 接口检测与模型检索 ---------------- */

// 各协议的“模型列表”端点：OpenAI 兼容与 Anthropic 都是 GET /models，Gemini 是 GET /models。
function fetchModelList(config) {
  const protocol = protocolOf(config);
  const key = String(config.apiKey || '').trim();
  if (!key) throw new Error('还没有配置接口密钥，请先填写密钥');
  const base = String(config.baseUrl || '').replace(/\/$/, '');
  if (!base) throw new Error('还没有配置接口地址');

  let url, headers;
  if (protocol === 'gemini') {
    url = base + '/models';
    headers = { 'x-goog-api-key': key };
  } else if (protocol === 'anthropic') {
    url = base + '/models';
    headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  } else {
    url = base + '/models';
    headers = { 'Authorization': 'Bearer ' + key };
  }
  return { url, headers, protocol };
}

// 从各家响应里抽出模型 id，并做基本清洗（去前缀、过滤非对话模型、去重、排序）。
function parseModelList(data, protocol) {
  let raw = [];
  if (protocol === 'gemini') {
    raw = ((data && data.models) || []).map((m) => m && m.name).filter(Boolean)
      .map((n) => String(n).replace(/^models\//, '').replace(/:.*$/, ''));
  } else {
    raw = ((data && data.data) || []).map((m) =>
      (typeof m === 'string' ? m : (m && (m.id || m.name)))).filter(Boolean).map(String);
  }
  const skip = /(embedding|embed|tts|text-to-speech|image|imagen|whisper|audio|realtime|moderation|dall|vision|ocr)/i;
  const prefer = /(gpt-4o-mini|deepseek-chat|qwen-plus|moonshot-v1-8k|glm-4-flash|gemini-2\.5-flash|claude-sonnet)/i;
  const chat = /(chat|flash|sonnet|mini|turbo|instruct)/i;
  const seen = new Set();
  const out = [];
  raw.forEach((id) => {
    id = id.trim();
    if (!id || seen.has(id) || skip.test(id)) return;
    seen.add(id);
    out.push(id);
  });
  out.sort((a, b) => {
    const rank = (x) => prefer.test(x) ? 0 : (chat.test(x) ? 1 : 2);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  return out.slice(0, 80);
}

// 把常见 HTTP / 网络错误翻译成中文诊断，减少用户排查成本。
function apiErrorHint(status, message) {
  const s = Number(status) || 0;
  const m = String(message || '').toLowerCase();
  if (s === 401 || /invalid.*key|authentication|unauthorized|invalid api key|invalid_api_key/.test(m))
    return '密钥无效或已过期，请检查是否复制完整、有没有多余空格。';
  if (s === 403 || /permission|forbidden|not authorized|insufficient|欠费|无权/.test(m))
    return '密钥没有权限，或账户未开通 / 已欠费，请到服务商控制台确认。';
  if (s === 404 || /not found|unknown model|model.*not.*exist|does not exist/.test(m))
    return '接口地址或模型名有误。部分服务商要求接口地址带 /v1 后缀，请对照服务商文档确认。';
  if (s === 429 || /rate limit|too many requests|quota/.test(m))
    return '请求过于频繁或额度已用尽，请稍后再试或检查账户余额。';
  if (/timeout|abort|timed?out|超时/.test(m))
    return '请求超时，请检查网络或代理设置，必要时换用其他网络环境。';
  if (/enotfound|getaddrinfo|network|fetch failed|econnrefused|eai_again/.test(m))
    return '无法连接服务器，请检查网络、代理，以及接口地址是否正确。';
  if (/json/.test(m))
    return '服务商返回的不是标准 JSON，请确认地址填的是 API 接口而非网页地址。';
  if (/没有返回内容/.test(String(message || '')))
    return '密钥和地址可用，但该模型没有返回内容，请换一个模型试试。';
  return '';
}

function extractApiError(data, resp) {
  let detail = '';
  if (data) {
    const e = data.error || data;
    detail = (typeof e === 'string' ? e : (e && (e.message || e.msg || e.error)) || '') || '';
  }
  return '接口返回 ' + resp.status + (detail ? '：' + (typeof detail === 'string' ? detail.slice(0, 300) : JSON.stringify(detail).slice(0, 300)) : '');
}

function withDefaultBaseUrl(cfg) {
  const out = Object.assign({}, cfg);
  if (String(out.baseUrl || '').trim()) return out;
  const protocol = protocolOf(out);
  out.baseUrl = protocol === 'anthropic' ? 'https://api.anthropic.com/v1'
    : protocol === 'gemini' ? 'https://generativelanguage.googleapis.com/v1beta'
    : 'https://api.deepseek.com';
  return out;
}

ipcMain.handle('ai:test', async (_, config) => {
  const cfg = withDefaultBaseUrl(Object.assign({}, DEFAULT_CONFIG, readJson(CONFIG_FILE, {}), config || {}));
  if (!cfg.apiKey) return { ok: false, error: '还没有填写接口密钥' };
  if (!cfg.model) return { ok: false, error: '还没有填写模型名称' };
  const t0 = Date.now();
  try {
    await aiChat(cfg, [{ role: 'user', content: '请只回复两个字：正常' }], 0, { testMode: true });
    return { ok: true, elapsed: Date.now() - t0, model: cfg.model, protocol: protocolOf(cfg) };
  } catch (err) {
    const message = err.message || '连接失败';
    return {
      ok: false,
      error: message,
      hint: apiErrorHint(Number((message.match(/接口返回\s*(\d{3})/) || [])[1]) || 0, message),
      elapsed: Date.now() - t0
    };
  }
});

ipcMain.handle('ai:models', async (_, config) => {
  const cfg = withDefaultBaseUrl(Object.assign({}, DEFAULT_CONFIG, readJson(CONFIG_FILE, {}), config || {}));
  let req;
  try {
    req = fetchModelList(cfg);
  } catch (err) {
    return { ok: false, error: err.message || '参数不完整', hint: '' };
  }
  try {
    const resp = await fetch(req.url, { method: 'GET', headers: req.headers, signal: AbortSignal.timeout(20000) });
    let data = null;
    try { data = await resp.json(); } catch (_) { data = null; }
    if (!resp.ok) {
      // 有些兼容接口不支持 GET /models，给出明确提示，但保留原始错误便于排查
      const message = extractApiError(data, resp);
      return {
        ok: false, error: message,
        hint: req.protocol === 'openai'
          ? '该接口不支持模型列表查询。可手动填写模型名后用「检测连接」验证。'
          : apiErrorHint(resp.status, message)
      };
    }
    if (!data) return { ok: false, error: '接口返回的不是有效 JSON', hint: '请确认接口地址是否正确。' };
    const models = parseModelList(data, req.protocol);
    if (!models.length) return { ok: false, error: '没有检索到可用的对话模型', hint: '可手动填写模型名后用「检测连接」验证。' };
    return { ok: true, models: models, protocol: req.protocol, total: models.length };
  } catch (err) {
    const message = err.message || '检索失败';
    return { ok: false, error: message, hint: apiErrorHint(0, message) };
  }
});

function parseTermQuestion(q) {
  const text = String(q || '').trim();
  const patterns = [
    /^什么是\s*([\s\S]+?)\s*[？?]?$/,
    /^([\s\S]+?)\s*是什么\s*[？?]?$/,
    /^(?:请\s*)?(?:解释一下|解释|说明一下|说明|讲讲|介绍一下)\s*([\s\S]+?)\s*[？?]?$/,
    /^([\s\S]+?)\s*(?:是什么意思|的意思是什么|什么意思)\s*[？?]?$/,
    /^what\s+is\s+([\s\S]+?)\s*\??$/i
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m && m[1] && m[1].trim()) {
      return m[1].replace(/^[\s"'“”‘’「」『』《》〈〉`*_]+|[\s"'“”‘’「」『』《》〈〉`*_？?！!。，,、；;：:]+$/g, '').trim();
    }
  }
  return null;
}

function systemPrompt(mode) {
  if (mode === 'translate') {
    return '你是一位专业的学术论文翻译助手。用户从论文中选中了一段原文，需要翻译成通顺准确的中文。\n' +
      '要求：\n' +
      '1. 忠实原意，学术表达规范，语句通顺自然，不要逐字硬译。\n' +
      '2. 专业术语保留通行的中文译法，必要时在括号里保留英文原词，例如“神经网络（neural network）”。\n' +
      '3. 公式、符号、数字、单位原样保留，用反引号包裹。\n' +
      '4. 只输出译文本身，不要加“以下是翻译”之类的说明，也不要复述原文。';
  }
  return '你是一位资深的学术论文阅读助手。用户正在读论文并询问一个专业术语或一段内容。\n' +
    '请结合用户提供的论文原文，解释这个术语，并说明它在这篇论文语境中的具体含义，而不是泛泛的词典定义。\n' +
    '要求：\n' +
    '1. 先给一句准确的定义，再讲它在文中的具体作用和所指。\n' +
    '2. 优先引用用户给出的原文句子来佐证解释。\n' +
    '3. 不要套用固定栏目或模板，自由组织语言，像导师当面讲解。\n' +
    '4. 重点突出，篇幅 200~350 字；必要时分段或用列表。\n' +
    '5. 关键术语可用 **加粗**，公式或专有记号用反引号包裹。\n' +
    '6. 不要复述问题，不要写"根据上下文"这类废话开头。';
}

function buildMessages(payload) {
  const term = payload.term || '';
  const context = payload.context || '';
  const history = payload.history || [];
  const parts = [];
  if (payload.mode === 'translate') {
    parts.push('请把下面这段论文原文翻译成准确的中文：');
    parts.push('\n' + (context || term));
    if (payload.paperName) parts.push('\n论文：' + payload.paperName);
  } else if (payload.mode === 'passage') {
    parts.push('用户在论文里选中了下面这段内容，请解释这段话讲的是什么，并重点讲清楚其中的专业术语：');
    parts.push('\n' + context);
  } else if (history.length) {
    parts.push('用户正在读一篇论文，之前已经解释过术语：' + term);
    if (context) parts.push('\n相关原文：\n' + context);
    parts.push('\n此前对话：');
    history.forEach((h) => parts.push('用户：' + h.q + '\n助手：' + h.a));
    parts.push('\n用户现在追问：' + payload.question);
  } else {
    parts.push('请解释术语：' + term);
    if (context) parts.push('\n它所在的原文段落：\n' + context);
    if (payload.paperName) parts.push('\n论文：' + payload.paperName);
  }
  return [
    { role: 'system', content: systemPrompt(payload.mode) },
    { role: 'user', content: parts.join('\n') }
  ];
}

ipcMain.handle('ai:ask', async (_, payload) => {
  const config = Object.assign({}, DEFAULT_CONFIG, readJson(CONFIG_FILE, {}));
  if (!config.apiKey) return { ok: false, error: '还没有配置 DeepSeek API Key，请到设置里填写' };
  const parsed = parseTermQuestion(payload.question || '');
  let specialMode = (payload.mode === 'translate' || payload.mode === 'passage') ? payload.mode : '';
  if (payload.mode === 'explain') specialMode = 'passage';
  const isFollow = !specialMode && !!(payload.term && payload.hasAnswer && !parsed);
  const term = specialMode ? (payload.context || '') : (parsed || (isFollow ? payload.term : (payload.question || '').trim()));
  const mode = specialMode || (isFollow ? 'follow' : 'term');

  try {
    const answer = await aiChat(config, buildMessages(Object.assign({}, payload, { term, mode })), config.temperature);
    return { ok: true, term, mode, answer: answer };
  } catch (err) {
    return { ok: false, error: err.message || '请求失败' };
  }
});

/* ---------------- IPC：导出 ---------------- */

ipcMain.handle('export:file', async (_, suggestedName, content, fmt) => {
  const filters = fmt === 'csv'
    ? [{ name: 'CSV', extensions: ['csv'] }]
    : [{ name: 'Markdown', extensions: ['md'] }];
  const result = await dialog.showSaveDialog(mainWindow, {
    title: '导出术语表',
    defaultPath: suggestedName,
    filters
  });
  if (result.canceled || !result.filePath) return false;
  fs.writeFileSync(result.filePath, content, 'utf8');
  return true;
});
