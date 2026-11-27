// 论文研读台 - 渲染进程
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const state = {
    papers: [],
    terms: {},
    config: {},
    presets: [],
    route: { groups: [], roots: [], updatedAt: 0, total: 0 },
    annotations: {},
    currentKey: null,
    currentPaper: null,
    pdf: null,
    page: 1,
    total: 0,
    scale: 1.35,
    rendering: false,
    pageViews: [],
    observer: null,
    gen: 0,
    pageText: '',
    current: null,
    loading: false,
    toastTimer: null,
    read: new Set(),
    openGroups: new Set(),
    openItems: new Set(),
    currentTab: 'read',
    lastSelection: null,
    editingNote: null,
    setupDirs: [],
    setupDraft: null,
    navView: 'plan',
    workspaces: [],
    activeSpace: ''
  };

  /* ---------------- 工具 ---------------- */

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function renderMarkdown(text) {
    const lines = String(text || '').split(/\r?\n/);
    let html = '';
    let listType = null;
    const closeList = () => { if (listType) { html += '</' + listType + '>'; listType = null; } };
    lines.forEach((raw) => {
      const line = raw.trim();
      if (!line) { closeList(); return; }
      const h = line.match(/^#{1,4}\s+(.+)$/);
      if (h) { closeList(); html += '<h3>' + inline(h[1]) + '</h3>'; return; }
      const ul = line.match(/^[-*]\s+(.+)$/);
      if (ul) {
        if (listType !== 'ul') { closeList(); html += '<ul>'; listType = 'ul'; }
        html += '<li>' + inline(ul[1]) + '</li>'; return;
      }
      const ol = line.match(/^\d+[.)]\s+(.+)$/);
      if (ol) {
        if (listType !== 'ol') { closeList(); html += '<ol>'; listType = 'ol'; }
        html += '<li>' + inline(ol[1]) + '</li>'; return;
      }
      closeList();
      html += '<p>' + inline(line) + '</p>';
    });
    closeList();
    return html;
  }

  function inline(s) {
    return escapeHtml(s)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  }

  function nowText(ts) {
    const d = new Date(ts || Date.now());
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' +
      String(d.getMinutes()).padStart(2, '0');
  }

  function fmtSize(n) {
    if (!n) return '';
    return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function switchTab(name) {
    state.currentTab = name;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    ['read', 'terms', 'notes'].forEach((v) => $('view-' + v).classList.toggle('active', v === name));
    if (name === 'terms') renderTerms();
    if (name === 'notes') renderNotes();
  }

  function normPath(p) {
    // 统一分隔符、去首尾引号/空白、折叠重复斜杠、去掉结尾斜杠、统一大小写。
    // 用于判断“是不是同一个文件夹”，避免 D:/a 与 D:\a\ 被当成两个空间。
    return String(p || '')
      .trim().replace(/^["']|["']$/g, '')
      .replace(/\\/g, '/').replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '').toLowerCase();
  }

  /* ---------------- AI 服务商下拉（设置与向导共用） ---------------- */

  function fillProviderSelect(id, currentId) {
    const sel = $(id);
    if (!sel) return;
    const presets = state.presets || [];
    sel.innerHTML = presets.map((p) =>
      '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.name) + '</option>').join('');
    // 优先用已保存的 provider；老配置没写 provider 时按 baseUrl 推断，最后兜底 DeepSeek
    let chosen = '';
    if (currentId && presets.some((p) => p.id === currentId)) chosen = currentId;
    if (!chosen && state.config.baseUrl) {
      const url = String(state.config.baseUrl).toLowerCase();
      chosen = url.indexOf('anthropic') >= 0 ? 'claude'
        : url.indexOf('googleapis') >= 0 ? 'gemini'
        : url.indexOf('dashscope') >= 0 ? 'qwen'
        : url.indexOf('moonshot') >= 0 ? 'kimi'
        : url.indexOf('bigmodel') >= 0 ? 'glm'
        : url.indexOf('volces') >= 0 ? 'doubao'
        : url.indexOf('openai.com') >= 0 ? 'openai' : '';
    }
    if (!chosen || !presets.some((p) => p.id === chosen)) chosen = 'deepseek';
    sel.value = chosen;
  }

  // 切换服务商：自动填入该预设的接口地址、模型、协议，并更新密钥申请地址提示。
  function applyProvider(prefix, id) {
    const p = (state.presets || []).find((x) => x.id === id);
    if (!p) return;
    const base = $(prefix + '-base');
    const model = $(prefix + '-model');
    const help = $(prefix + '-key-help');
    if (base) base.value = p.baseUrl || '';
    if (model) model.value = p.model || '';
    if (help) {
      help.textContent = p.keyUrl
        ? '密钥申请：' + p.keyUrl + '。地址与模型可手动修改。'
        : '自定义兼容接口：填写接口地址与模型名；密钥只存本机。';
    }
  }

  function bindProvider(prefix) {
    const sel = $(prefix + '-provider');
    if (!sel) return;
    sel.addEventListener('change', () => applyProvider(prefix, sel.value));
  }

  /* ---------------- 接口检测与模型检索（设置与向导共用） ---------------- */

  // 收集当前表单里的接口配置；设置与向导的 input id 前缀不同，用 prefix 统一。
  function collectApiConfig(prefix) {
    const providerId = $(prefix + '-provider') ? $(prefix + '-provider').value : 'deepseek';
    const p = (state.presets || []).find((x) => x.id === providerId) || {};
    return {
      provider: providerId,
      protocol: p.protocol || 'openai',
      apiKey: $(prefix + '-key') ? $(prefix + '-key').value.trim() : (state.config.apiKey || ''),
      baseUrl: $(prefix + '-base') ? $(prefix + '-base').value.trim() : (p.baseUrl || ''),
      model: $(prefix + '-model') ? $(prefix + '-model').value.trim() : ''
    };
  }

  function setApiStatus(prefix, kind, text) {
    const box = $(prefix + '-test-status');
    if (!box) return;
    box.className = 'api-status ' + kind;
    box.textContent = text;
    box.classList.remove('hidden');
  }

  function bindApiTools(prefix) {
    // 密钥显示 / 隐藏
    const keyInput = $(prefix + '-key');
    const toggle = $(prefix + '-key-toggle');
    if (keyInput && toggle) {
      toggle.addEventListener('click', () => {
        const show = keyInput.type === 'password';
        keyInput.type = show ? 'text' : 'password';
        toggle.textContent = show ? '隐藏' : '显示';
      });
    }

    const testBtn = $(prefix + '-btn-test');
    const modelsBtn = $(prefix + '-btn-models');

    // 配置变化后清空上次结果，避免误导
    [prefix + '-key', prefix + '-base', prefix + '-model', prefix + '-provider'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', clearApiResult.bind(null, prefix));
      el.addEventListener('change', clearApiResult.bind(null, prefix));
    });

    if (testBtn) testBtn.addEventListener('click', async () => {
      const cfg = collectApiConfig(prefix);
      if (!cfg.apiKey) { setApiStatus(prefix, 'warn', '请先填写接口密钥'); return; }
      if (!cfg.model) { setApiStatus(prefix, 'warn', '请先填写模型名称，或点「获取模型」选择一个'); return; }
      testBtn.disabled = true;
      modelsBtn && (modelsBtn.disabled = true);
      setApiStatus(prefix, 'loading', '正在连接并发送请求，请稍候…');
      try {
        const res = await window.api.testAI(cfg);
        if (res.ok) {
          const ms = typeof res.elapsed === 'number' ? res.elapsed + ' ms' : '';
          setApiStatus(prefix, 'ok', '✓ 连接成功 · 模型 ' + (res.model || cfg.model) + ' · ' + ms);
        } else {
          setApiStatus(prefix, 'error',
            '✗ 连接失败：' + (res.error || '未知错误') + (res.hint ? '\n' + res.hint : ''));
        }
      } catch (err) {
        setApiStatus(prefix, 'error', '✗ 检测失败：' + (err.message || '未知错误'));
      } finally {
        testBtn.disabled = false;
        modelsBtn && (modelsBtn.disabled = false);
      }
    });

    if (modelsBtn) modelsBtn.addEventListener('click', async () => {
      const cfg = collectApiConfig(prefix);
      if (!cfg.apiKey) { setApiStatus(prefix, 'warn', '请先填写接口密钥'); return; }
      modelsBtn.disabled = true;
      testBtn && (testBtn.disabled = true);
      setApiStatus(prefix, 'loading', '正在检索该密钥可用的模型…');
      try {
        const res = await window.api.getModels(cfg);
        if (res.ok) {
          renderModelCandidates(prefix, res.models || []);
          setApiStatus(prefix, 'ok', '检索到 ' + (res.total || res.models.length) + ' 个可用模型，点下方模型名即可填入。');
        } else {
          $(prefix + '-models-box').classList.add('hidden');
          setApiStatus(prefix, 'error',
            '检索失败：' + (res.error || '未知错误') + (res.hint ? '\n' + res.hint : ''));
        }
      } catch (err) {
        setApiStatus(prefix, 'error', '检索失败：' + (err.message || '未知错误'));
      } finally {
        modelsBtn.disabled = false;
        testBtn && (testBtn.disabled = false);
      }
    });
  }

  function clearApiResult(prefix) {
    const status = $(prefix + '-test-status');
    if (status) status.classList.add('hidden');
    const box = $(prefix + '-models-box');
    if (box) box.classList.add('hidden');
  }

  function renderModelCandidates(prefix, models) {
    const box = $(prefix + '-models-box');
    if (!box || !models.length) return;
    box.innerHTML = '';
    const label = document.createElement('div');
    label.className = 'models-box-label';
    label.textContent = '可用模型（点击填入）：';
    box.appendChild(label);
    models.forEach((m) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'model-chip' + (m === $(prefix + '-model').value.trim() ? ' active' : '');
      chip.textContent = m;
      chip.title = m;
      chip.addEventListener('click', () => {
        $(prefix + '-model').value = m;
        box.querySelectorAll('.model-chip').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
      });
      box.appendChild(chip);
    });
    box.classList.remove('hidden');
  }

  /* ---------------- 文件夹控件（设置与向导共用） ---------------- */

  function renderFolderChips(id, dirs, onChange) {
    const box = $(id);
    if (!box) return;
    box.innerHTML = '';
    if (!dirs.length) {
      box.innerHTML = '<div class="nav-empty">尚未添加文件夹</div>';
      return;
    }
    dirs.forEach((d, i) => {
      const chip = document.createElement('div');
      chip.className = 'folder-chip';
      const label = document.createElement('span');
      label.textContent = d;
      const del = document.createElement('button');
      del.textContent = '×';
      del.title = '移除';
      del.addEventListener('click', () => {
        dirs.splice(i, 1);
        renderFolderChips(id, dirs, onChange);
        if (onChange) onChange();
      });
      chip.appendChild(label);
      chip.appendChild(del);
      box.appendChild(chip);
    });
  }

  function bindFolderControls(prefix, dirsOf, onChange) {
    const addUnique = (paths) => {
      const dirs = dirsOf();
      (paths || []).forEach((p) => {
        const clean = String(p || '').trim().replace(/^["']|["']$/g, '');
        if (clean && !dirs.some((d) => normPath(d) === normPath(clean))) dirs.push(clean);
      });
      renderFolderChips(prefix + '-folders', dirs, onChange);
      if (onChange) onChange();
    };
    $(prefix + '-folder-add').addEventListener('click', () => {
      const input = $(prefix + '-folder-input');
      if (!input.value.trim()) { toast('请先填写文件夹路径'); return; }
      addUnique([input.value]);
      input.value = '';
    });
    $(prefix + '-folder-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $(prefix + '-folder-add').click();
    });
    $(prefix + '-folder-pick').addEventListener('click', async () => {
      const paths = await window.api.pickFolders();
      if (paths && paths.length) addUnique(paths);
    });
  }

  /* ---------------- 首次设置向导 ---------------- */

  function showSetup(step) {
    $('setup-key').value = state.config.apiKey || '';
    $('setup-base').value = state.config.baseUrl || 'https://api.deepseek.com';
    $('setup-model').value = state.config.model || 'deepseek-chat';
    fillProviderSelect('setup-provider', state.config.provider);
    applyProvider('setup', $('setup-provider').value);
    // 恢复用户上次手动改过的地址/模型（如果有）
    if (state.config.baseUrl) $('setup-base').value = state.config.baseUrl;
    if (state.config.model) $('setup-model').value = state.config.model;
    $('setup-mentor-name').value = state.config.mentorName || '';
    $('setup-mentor-field').value = state.config.mentorField || '';
    $('setup-mentor-note').value = state.config.mentorNote || '';
    state.setupDirs = (state.config.paperDirs || []).slice();
    renderFolderChips('setup-folders', state.setupDirs, null);
    clearApiResult('setup');
    $('setup-result').textContent = '';
    $('setup-finish').disabled = true;
    state.setupAutoScanned = false;
    gotoSetupStep(step || 1);
    $('setup-mask').classList.remove('hidden');
  }

  function gotoSetupStep(n) {
    for (let i = 1; i <= 3; i++) {
      const pane = $('setup-pane-' + i);
      if (pane) pane.classList.toggle('active', i === n);
      const step = document.querySelector('.setup-step[data-step="' + i + '"]');
      if (step) {
        step.classList.toggle('active', i === n);
        step.classList.toggle('done', i < n);
      }
    }
    if (n === 3) {
      const key = ($('setup-key').value || '').trim();
      const mn = ($('setup-mentor-name').value || '').trim();
      const mf = ($('setup-mentor-field').value || '').trim();
      const mnote = ($('setup-mentor-note').value || '').trim();
      $('setup-summary').innerHTML =
        '<div>接口密钥：<b>' + (key ? '已填写（' + escapeHtml(key.slice(0, 6)) + '…）' : '未填写') + '</b></div>' +
        '<div>论文文件夹：<b>' + state.setupDirs.length + ' 个</b></div>' +
        state.setupDirs.map((d) => '<div style="font-size:11px;color:var(--ink-3)">· ' + escapeHtml(d) + '</div>').join('') +
        '<div style="margin-top:6px">导师定制：<b>' +
          (mn || mf || mnote
            ? escapeHtml([mn && '导师 ' + mn, mf && '方向：' + mf, mnote && '要求：' + mnote].filter(Boolean).join('；'))
            : '未填写（按通用顺序规划）') +
        '</b></div>';
      // 选完路径进入此步即自动检索论文、AI 规划并保存，无需再点按钮
      if (!state.setupAutoScanned) {
        state.setupAutoScanned = true;
        setTimeout(() => setupScan(), 60);
      }
    }
  }

  function setupCollect() {
    const providerId = $('setup-provider') ? $('setup-provider').value : 'deepseek';
    const p = (state.presets || []).find((x) => x.id === providerId) || {};
    return {
      apiKey: $('setup-key').value.trim(),
      provider: providerId,
      protocol: p.protocol || 'openai',
      baseUrl: $('setup-base').value.trim() || 'https://api.deepseek.com',
      model: $('setup-model').value.trim() || 'deepseek-chat',
      temperature: state.config.temperature || 0.3,
      mentorName: $('setup-mentor-name').value.trim(),
      mentorField: $('setup-mentor-field').value.trim(),
      mentorNote: $('setup-mentor-note').value.trim()
    };
  }

  async function setupScan() {
    $('setup-result').textContent = '正在检索论文，AI 自动生成学习路线…';
    state.config = Object.assign({}, state.config, setupCollect());
    await window.api.saveConfig(state.config);
    const wr = await window.api.addWorkspaces(state.setupDirs.slice());
    if (wr && wr.added) await reloadWorkspaceData();
    const res = await updateRoute(false);
    if (!res) {
      $('setup-result').textContent = '生成失败，请检查论文文件夹与接口配置后重试。';
      return;
    }
    let msg = '已检索 ' + res.route.total + ' 篇 PDF，AI 规划 ' + res.route.groups.length + ' 个阶段。';
    if (res.generated) msg += ' 学习路线已由 AI 生成并保存。';
    else if (res.reused) msg += ' 论文无变化，沿用已保存的 AI 路线。';
    if (res.error) msg += ' AI 规划失败（' + res.error + '），已按文件夹显示，可稍后重试。';
    if (res.migrated) msg += ' 已迁移 ' + res.migrated + ' 条旧已读记录。';
    $('setup-result').textContent = msg;
    $('setup-finish').disabled = false;
  }

  function bindSetupEvents() {
    bindProvider('setup');
    bindApiTools('setup');
    bindFolderControls('setup', () => state.setupDirs, null);
    $('setup-next-1').addEventListener('click', () => {
      state.setupDraft = setupCollect();
      gotoSetupStep(2);
    });
    $('setup-next-2').addEventListener('click', () => {
      if (!state.setupDirs.length) { toast('请至少添加一个论文文件夹'); return; }
      gotoSetupStep(3);
    });
    $('setup-back-2').addEventListener('click', () => gotoSetupStep(1));
    $('setup-back-3').addEventListener('click', () => gotoSetupStep(2));
    $('setup-scan').addEventListener('click', setupScan);
    $('setup-finish').addEventListener('click', async () => {
      state.config.setupDone = true;
      await window.api.saveConfig(state.config);
      $('setup-mask').classList.add('hidden');
      renderMentorLine();
      toast('设置完成，开始研读吧');
    });
    $('setup-skip').addEventListener('click', () => $('setup-mask').classList.add('hidden'));
  }

  /* ---------------- 通用学习路线 ---------------- */

  function routeKeys() {
    const keys = [];
    (state.route.groups || []).forEach((g) => (g.items || []).forEach((it) => keys.push(it.key)));
    return keys;
  }

  function findRouteItem(key) {
    for (const g of state.route.groups || []) {
      const it = (g.items || []).find((x) => x.key === key);
      if (it) return { item: it, group: g };
    }
    return null;
  }

  function updateRouteSummary() {
    const roots = state.route.roots || [];
    const when = state.route.updatedAt ? nowText(state.route.updatedAt) : '尚未扫描';
    $('plan-sub').textContent = roots.length
      ? roots.join(' · ') + ' · 更新于 ' + when
      : '尚未设置论文文件夹，点「更新路线」或设置向导开始';
  }

  function renderWorkspaceSelect() {
    const sel = $('space-select');
    if (!sel) return;
    const spaces = state.workspaces || [];
    sel.innerHTML = spaces.length
      ? spaces.map((s) => '<option value="' + escapeHtml(s.id) + '">' + escapeHtml(s.name) + '</option>').join('')
      : '<option value="">（无工作空间）</option>';
    sel.value = state.activeSpace || '';
    const rm = $('space-remove');
    if (rm) rm.disabled = !state.activeSpace;
  }

  async function addWorkspaceFlow() {
    const paths = await window.api.pickFolders();
    if (!paths || !paths.length) return;
    const res = await window.api.addWorkspaces(paths);
    if (!res) return;
    // 重复文件夹不再创建，也不重复显示；明确告诉用户哪些被跳过。
    const dup = (res.duplicates || []).length;
    const inv = (res.invalid || []).length;
    if (!res.added) {
      const parts = [];
      if (dup) parts.push('已存在 ' + dup + ' 个，未重复添加');
      if (inv) parts.push('无效路径 ' + inv + ' 个');
      toast(parts.length ? parts.join('；') : '这些文件夹已在空间中');
      return;
    }
    await reloadWorkspaceData();
    let msg = '已新增 ' + res.added + ' 个工作空间';
    if (dup) msg += '，跳过重复 ' + dup + ' 个';
    if (inv) msg += '，无效 ' + inv + ' 个';
    toast(msg + '，正在生成路线…');
    await updateRoute(false);
    updateRouteSummary();
    renderPlan();
  }

  async function switchWorkspaceFlow(id) {
    if (!id || id === state.activeSpace) return;
    const ok = await window.api.switchWorkspace(id);
    if (!ok) return;
    await reloadWorkspaceData();
    toast('已切换工作空间：' + ((state.workspaces || []).find((s) => s.id === id) || {}).name);
  }

  async function removeWorkspaceFlow() {
    const id = state.activeSpace;
    if (!id) return;
    const space = (state.workspaces || []).find((s) => s.id === id);
    if (!confirm('移除工作空间「' + (space ? space.name : '') + '」？\n只解除关联，不会删除文件夹里的 PDF。')) return;
    await window.api.removeWorkspace(id);
    await reloadWorkspaceData();
    toast('工作空间已移除');
  }

  async function reloadWorkspaceData() {
    const data = await window.api.getData();
    state.config = data.config || state.config;
    state.presets = data.presets || [];
    state.workspaces = data.workspaces || [];
    state.activeSpace = data.activeSpace || '';
    state.route = data.route && data.route.groups ? data.route : { groups: [], roots: [], updatedAt: 0, total: 0 };
    state.read = new Set((data.progress && data.progress.read) || []);
    state.annotations = data.annotations || {};
    state.terms = data.terms || {};
    state.openGroups = new Set();
    state.openItems = new Set();
    if (state.route.groups.length) state.openGroups.add(state.route.groups[0].key);
    renderWorkspaceSelect();
    updateRouteSummary();
    renderMentorLine();
    renderPlan();
    renderTerms();
    renderNotePaperSelect();
    renderNotes();
  }

  function renderPlan() {
    const list = $('stage-list');
    if (!list) return;
    const keys = routeKeys();
    const readCount = keys.filter((k) => state.read.has(k)).length;
    const groups = state.route.groups || [];
    let current = -1;
    groups.forEach((g, i) => {
      if (current < 0 && (g.items || []).some((it) => !state.read.has(it.key))) current = i;
    });
    $('prog-fill').style.width = (keys.length ? readCount / keys.length * 100 : 0) + '%';
    $('prog-num').textContent = '已读 ' + readCount + ' / ' + keys.length + ' 篇';
    $('prog-tip').textContent = current < 0
      ? (keys.length ? '全部读完' : '等待扫描')
      : '当前：' + groups[current].name;

    if (!groups.length) {
      list.innerHTML = '<div class="nav-empty" style="padding:18px 8px;line-height:1.8">' +
        '还没有学习路线。<br>先在设置里添加论文文件夹，再点「更新路线」。</div>';
      return;
    }

    let html = '';
    groups.forEach((g) => {
      const done = (g.items || []).filter((it) => state.read.has(it.key)).length;
      const total = (g.items || []).length;
      const allDone = total > 0 && done === total;
      const isOpen = state.openGroups.has(g.key);
      const isCur = groups[current] && groups[current].key === g.key;
      html += '<div class="stage' + (isCur ? ' current' : '') + (allDone ? ' done' : '') + (isOpen ? ' open' : '') + '">';
      html += '<div class="stage-head" data-toggle-stage="' + escapeHtml(g.key) + '">';
      html += '<div class="stage-num">' + (allDone ? '✓' : String(g.items.length)) + '</div>';
      html += '<div class="stage-main"><div class="stage-name">' + escapeHtml(g.name) + '</div>' +
        '<div class="stage-stat">' + done + ' / ' + total + ' 篇' + (isCur ? ' · 当前' : '') + '</div>' +
        (g.goal ? '<div class="stage-goal-inline">' + escapeHtml(g.goal) + '</div>' : '') + '</div>';
      html += '<span class="stage-chev">▶</span></div>';
      if (isOpen) {
        g.items.forEach((it) => {
          const isRead = state.read.has(it.key);
          const isItemOpen = state.openItems.has(it.key);
          const active = !!(state.currentPaper && normPath(it.path) === normPath(state.currentPaper.path));
          html += '<div class="plan-item' + (isRead ? ' done' : '') + (active ? ' active' : '') + '">';
          html += '<div class="item-line"><input type="checkbox" class="item-check" data-check="' + escapeHtml(it.key) + '"' +
            (isRead ? ' checked' : '') + ' title="标记已读">';
          html += '<div class="item-name" data-toggle-item="' + escapeHtml(it.key) + '">' + escapeHtml(it.name) + '</div></div>';
          html += '<div class="item-meta"><span>' + escapeHtml(it.rel) + '</span>' +
            (it.size ? '<span>' + fmtSize(it.size) + '</span>' : '') + '</div>';
          if (isItemOpen) {
            if (it.reason) html += '<div class="item-reason">' + escapeHtml(it.reason) + '</div>';
            html += '<div class="item-meta" style="margin-left:20px">' + escapeHtml(nowText(it.mtime)) + '</div>';
            html += '<div class="item-btns">';
            html += '<button class="item-btn primary" data-read="' + escapeHtml(it.key) + '">在 App 中阅读</button>';
            html += '<button class="item-btn" data-openitem="' + escapeHtml(it.key) + '">打开原件</button>';
            html += '<button class="item-btn" data-copyitem="' + escapeHtml(it.key) + '">复制路径</button>';
            html += '<button class="item-btn" data-annitem="' + escapeHtml(it.key) + '">批注</button>';
            html += '</div>';
          }
          html += '</div>';
        });
      }
      html += '</div>';
    });
    list.innerHTML = html;
  }

  // 切换论文时，左栏学习路线自动展开并定位到对应条目
  function syncRouteToCurrentPaper() {
    if (!state.currentPaper) return;
    let hit = null;
    (state.route.groups || []).forEach((g) => (g.items || []).forEach((it) => {
      if (normPath(it.path) === normPath(state.currentPaper.path)) hit = { item: it, group: g };
    }));
    if (!hit) return;
    state.openGroups.add(hit.group.key);
    state.openItems.add(hit.item.key);
    renderPlan();
    const target = Array.from($('stage-list').querySelectorAll('[data-toggle-item]'))
      .find((el) => el.getAttribute('data-toggle-item') === hit.item.key);
    if (target) target.scrollIntoView({ block: 'center' });
  }

  async function updateRoute(notify, opts) {
    const space = (state.workspaces || []).find((s) => s.id === state.activeSpace);
    if (!space) {
      if (notify) { toast('请先导入论文文件夹'); addWorkspaceFlow(); }
      return null;
    }
    if (notify) toast('正在检索论文，AI 规划学习路线…');
    const res = await window.api.planRoute(opts || {});
    if (!res || !res.route) { if (notify) toast('生成路线失败'); return null; }
    state.route = res.route;
    state.read = new Set(res.read || []);
    if (!state.openGroups.size && state.route.groups.length) state.openGroups.add(state.route.groups[0].key);
    updateRouteSummary();
    renderPlan();
    renderNotePaperSelect();
    if (notify) {
      if (res.generated) toast('AI 已生成学习路线：' + res.route.total + ' 篇，已读状态保留');
      else if (res.reused) toast('路线未变化，沿用已保存的规划');
      else if (res.error) toast('检索完成，但 AI 规划失败：' + res.error + '（已按文件夹显示）');
      else toast('路线已更新：' + res.route.total + ' 篇 PDF，已读状态保留');
    }
    return res;
  }

  async function openRouteItem(key) {
    const found = findRouteItem(key);
    if (!found) return;
    const res = await window.api.openPathPaper(found.item.path, found.item.name);
    if (!res.ok) { toast('打开失败：' + res.error); return; }
    state.papers = await window.api.listPapers();
    renderPapers();
    await openPaper(res.paper);
    renderPlan();
    renderNotePaperSelect();
    renderNotes();
  }

  async function openRouteSource(key) {
    const found = findRouteItem(key);
    if (!found) return;
    await window.api.openExternal(found.item.path);
    toast('已调用系统程序打开原件');
  }

  async function copyRoutePath(key) {
    const found = findRouteItem(key);
    if (!found) return;
    await window.api.copyText(found.item.path.replace(/\//g, '\\'));
    toast('路径已复制');
  }

  function bindPlanEvents() {
    $('plan-refresh').addEventListener('click', () => updateRoute(true));
    $('btn-refresh-route').addEventListener('click', () => updateRoute(true));
    $('plan-expand').addEventListener('click', () => {
      (state.route.groups || []).forEach((g) => state.openGroups.add(g.key));
      renderPlan();
    });
    $('plan-collapse').addEventListener('click', () => {
      state.openGroups.clear();
      state.openItems.clear();
      renderPlan();
    });
    $('plan-reset').addEventListener('click', async () => {
      if (!confirm('确定重置全部已读标记？此操作不可撤销。')) return;
      state.read.clear();
      await window.api.saveProgress([]);
      renderPlan();
      toast('已读进度已重置');
    });
    const list = $('stage-list');
    list.addEventListener('click', async (e) => {
      const t = e.target;
      if (t.closest('[data-check]')) return;
      const stage = t.closest('[data-toggle-stage]');
      if (stage) {
        const key = stage.getAttribute('data-toggle-stage');
        if (state.openGroups.has(key)) state.openGroups.delete(key);
        else state.openGroups.add(key);
        renderPlan();
        return;
      }
      const item = t.closest('[data-toggle-item]');
      if (item) {
        const key = item.getAttribute('data-toggle-item');
        if (state.openItems.has(key)) state.openItems.delete(key);
        else state.openItems.add(key);
        renderPlan();
        return;
      }
      const read = t.closest('[data-read]');
      if (read) { await openRouteItem(read.getAttribute('data-read')); return; }
      const open = t.closest('[data-openitem]');
      if (open) { await openRouteSource(open.getAttribute('data-openitem')); return; }
      const copy = t.closest('[data-copyitem]');
      if (copy) { await copyRoutePath(copy.getAttribute('data-copyitem')); return; }
      const ann = t.closest('[data-annitem]');
      if (ann) {
        const key = ann.getAttribute('data-annitem');
        const found = findRouteItem(key);
        if (!found) return;
        const res = await window.api.openPathPaper(found.item.path, found.item.name);
        if (!res.ok) { toast('打开失败：' + res.error); return; }
        state.papers = await window.api.listPapers();
        renderPapers();
        await openPaper(res.paper);
        createNote('', state.page);
      }
    });
    list.addEventListener('change', async (e) => {
      const chk = e.target.closest('[data-check]');
      if (!chk) return;
      const key = chk.getAttribute('data-check');
      if (chk.checked) state.read.add(key);
      else state.read.delete(key);
      await window.api.saveProgress(Array.from(state.read));
      renderPlan();
    });
  }

  /* ---------------- 论文库 ---------------- */

  function renderPapers() {
    const box = $('paper-list');
    box.innerHTML = '';
    $('paper-count').textContent = state.papers.length;
    if (!state.papers.length) box.innerHTML = '<div class="nav-empty">还没有论文，点下方按钮导入</div>';
    state.papers.slice().sort((a, b) => (b.lastOpenAt || b.addedAt) - (a.lastOpenAt || a.addedAt)).forEach((p) => {
      const div = document.createElement('div');
      div.className = 'paper-item' + (p.key === state.currentKey ? ' active' : '');
      div.innerHTML = '<div>' + escapeHtml(p.name) + '</div>' +
        '<div class="paper-sub">' + (p.lastOpenAt ? '最近读于 ' + nowText(p.lastOpenAt) : '未打开') + '</div>';
      div.addEventListener('click', () => openPaper(p));
      box.appendChild(div);
    });
    const add = document.createElement('button');
    add.className = 'nav-add';
    add.textContent = '+ 导入 PDF';
    add.addEventListener('click', pickPapers);
    box.appendChild(add);
    renderPaperSwitch();
  }

  function renderPaperSwitch() {
    const sel = $('paper-switch');
    if (!sel) return;
    sel.innerHTML = state.papers.slice()
      .sort((a, b) => (b.lastOpenAt || b.addedAt) - (a.lastOpenAt || a.addedAt))
      .map((p) => '<option value="' + escapeHtml(p.key) + '">' + escapeHtml(p.name) + '</option>').join('');
    if (state.currentKey) sel.value = state.currentKey;
  }

  async function pickPapers() {
    const papers = await window.api.pickPapers();
    if (!papers || !papers.length) return;
    state.papers = papers;
    renderPapers();
    toast('已导入 ' + papers.length + ' 篇论文');
    if (!state.currentKey) await openPaper(papers[0]);
  }

  /* ---------------- PDF 连续滚动渲染 ---------------- */

  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'node_modules/pdfjs-dist/build/pdf.worker.js';
  }

  function resetPages() {
    if (state.observer) { state.observer.disconnect(); state.observer = null; }
    state.pageViews = [];
    state.gen++;
    $('pages-container').innerHTML = '';
  }

  // 占位页必须用每页真实尺寸。过去写死 612×792（Letter），而论文多为
  // A4(595×842) 或其他尺寸；占位与渲染尺寸不一致会让 offsetTop 逐页累积偏移，
  // 导致滚动定位错乱、大量页面进不了视口而渲染不出来（表现为“页面不全”）。
  async function buildPageShells() {
    const container = $('pages-container');
    container.innerHTML = '';
    state.pageViews = [];
    const gen = state.gen;

    // 并发分批取每页真实尺寸（只取 viewport，不渲染，速度快）
    const sizes = [];
    try {
      const BATCH = 24;
      for (let start = 1; start <= state.total; start += BATCH) {
        const end = Math.min(state.total, start + BATCH - 1);
        const jobs = [];
        for (let i = start; i <= end; i++) {
          jobs.push(state.pdf.getPage(i).then((p) => {
            const vp = p.getViewport({ scale: 1 });
            return { w: vp.width, h: vp.height };
          }));
        }
        const part = await Promise.all(jobs);
        if (gen !== state.gen) return; // 期间切换了论文/缩放，放弃旧构建
        sizes.push(...part);
      }
    } catch (_) {
      // 取尺寸失败时退回 A4，至少比写死 Letter 更接近
      while (sizes.length < state.total) sizes.push({ w: 595, h: 842 });
    }

    // 可用宽度：让最宽的一页（含横版）也能完整显示，避免横向溢出被裁切
    const availW = Math.max(320, $('pdf-scroll').clientWidth - 40);
    let maxW = 0;
    sizes.forEach((s) => { if (s && s.w > maxW) maxW = s.w; });
    const fitScale = maxW ? Math.min(1, availW / (maxW * state.scale)) : 1;
    state.fitScale = fitScale;

    const frag = document.createDocumentFragment();
    for (let i = 1; i <= state.total; i++) {
      const sz = sizes[i - 1] || { w: 595, h: 842 };
      const view = document.createElement('div');
      view.className = 'pdf-page';
      view.dataset.page = String(i);
      view.style.width = Math.floor(sz.w * state.scale * fitScale) + 'px';
      view.style.height = Math.floor(sz.h * state.scale * fitScale) + 'px';
      view.innerHTML = '<div class="page-loading">第 ' + i + ' 页</div>';
      frag.appendChild(view);
      state.pageViews.push({ el: view, num: i, rendered: false, rendering: false, canvas: null, textLayer: null, text: '' });
    }
    container.appendChild(frag);
    observePages();
  }

  function observePages() {
    if (!('IntersectionObserver' in window)) {
      state.pageViews.forEach((v) => renderPageInto(v));
      return;
    }
    state.observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const num = parseInt(entry.target.dataset.page, 10);
        const view = state.pageViews[num - 1];
        state.observer.unobserve(entry.target);
        if (view) renderPageInto(view);
      });
    }, { root: $('pdf-scroll'), rootMargin: '700px 0px', threshold: 0 });
    state.pageViews.forEach((v) => state.observer.observe(v.el));
  }

  async function renderPageInto(view) {
    if (!state.pdf || view.rendered || view.rendering) return;
    const gen = state.gen;
    view.rendering = true;
    try {
      const page = await state.pdf.getPage(view.num);
      if (gen !== state.gen) return;
      const effScale = state.scale * (state.fitScale || 1);
      const viewport = page.getViewport({ scale: effScale });
      const w = Math.floor(viewport.width);
      const h = Math.floor(viewport.height);
      view.el.style.width = w + 'px';
      view.el.style.height = h + 'px';

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = w + 'px';
      canvas.style.height = h + 'px';
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      view.el.insertBefore(canvas, view.el.firstChild);

      await page.render({ canvasContext: ctx, viewport: viewport }).promise;
      if (gen !== state.gen) return;

      const textLayerDiv = document.createElement('div');
      textLayerDiv.className = 'textLayer';
      textLayerDiv.style.width = w + 'px';
      textLayerDiv.style.height = h + 'px';
      textLayerDiv.style.setProperty('--scale-factor', String(effScale));
      view.el.appendChild(textLayerDiv);
      const textContent = await page.getTextContent();
      if (gen !== state.gen) return;
      view.text = joinPdfText(textContent.items.map((i) => i.str || ''));
      await window.pdfjsLib.renderTextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport: viewport
      }).promise;
      if (gen !== state.gen) return;
      view.rendered = true;
      view.canvas = canvas;
      view.textLayer = textLayerDiv;
      const loading = view.el.querySelector('.page-loading');
      if (loading) loading.remove();
    } catch (err) {
      const detail = (err && (err.message || err.name)) ? (err.message || err.name) : String(err);
      const loading = view.el.querySelector('.page-loading');
      if (loading) {
        loading.textContent = '第 ' + view.num + ' 页渲染失败：' + detail;
        loading.classList.add('page-error');
        loading.title = detail;
      }
      console.error('PDF 第 ' + view.num + ' 页渲染失败', err);
    } finally {
      view.rendering = false;
    }
  }

  function showPdfError(name, message) {
    $('pdf-empty').classList.add('hidden');
    $('pages-container').classList.add('hidden');
    $('pdf-error').classList.remove('hidden');
    $('pdf-error-name').textContent = name || '';
    $('pdf-error-msg').textContent = message || '未知错误';
    state.pdf = null;
  }

  function clearPdfError() {
    const box = $('pdf-error');
    if (box) box.classList.add('hidden');
  }

  async function openPaper(paper) {
    if (state.rendering) return;
    state.rendering = true;
    state.currentKey = paper.key;
    state.currentPaper = paper;
    $('current-title').textContent = paper.name;
    renderPapers();
    await window.api.touchPaper(paper.key);
    paper.lastOpenAt = Date.now();

    const res = await window.api.loadPaper(paper.path);
    if (!res.ok) {
      showPdfError(paper.name, res.error);
      toast('读取失败：' + res.error);
      state.rendering = false;
      return;
    }
    try {
      clearPdfError();
      state.pdf = await window.pdfjsLib.getDocument({
        data: new Uint8Array(res.data),
        cMapUrl: 'node_modules/pdfjs-dist/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: 'node_modules/pdfjs-dist/standard_fonts/'
      }).promise;
    } catch (err) {
      const detail = (err && (err.message || err.name)) ? (err.message || err.name) : String(err);
      showPdfError(paper.name, 'PDF 解析失败：' + detail +
        '。文件可能已加密、受权限保护或内部损坏，可尝试用系统程序打开原件。');
      state.rendering = false;
      return;
    }
    state.total = state.pdf.numPages;
    $('page-total').textContent = state.total;
    state.page = 1;
    $('page-num').value = 1;
    $('pdf-empty').classList.add('hidden');
    $('pages-container').classList.remove('hidden');
    resetPages();
    await buildPageShells();
    await loadOutline();
    syncRouteToCurrentPaper();
    renderNotePaperSelect();
    renderNotes();
    state.rendering = false;
  }

  async function applyZoom(nextScale) {
    const oldPage = state.page;
    state.scale = Math.min(2.5, Math.max(0.7, nextScale));
    $('zoom-label').textContent = Math.round(state.scale * 100) + '%';
    if (!state.pdf) return;
    resetPages();
    await buildPageShells();
    gotoPage(oldPage);
  }

  function gotoPage(num) {
    if (!num || num < 1 || num > state.total) return;
    const view = state.pageViews[num - 1];
    if (!view) return;
    state.page = num;
    $('page-num').value = num;
    const scroll = $('pdf-scroll');
    scroll.scrollTop = view.el.offsetTop - $('pages-container').offsetTop;
    if (!view.rendered) renderPageInto(view);
  }

  function updatePageOnScroll() {
    if (!state.pageViews.length) return;
    const scroll = $('pdf-scroll');
    const anchor = scroll.scrollTop + 80;
    let current = 1;
    const base = $('pages-container').offsetTop;
    for (const v of state.pageViews) {
      if (v.el.offsetTop - base <= anchor) current = v.num;
      else break;
    }
    if (current !== state.page) {
      state.page = current;
      $('page-num').value = current;
    }
  }

  async function loadOutline() {
    const box = $('outline-list');
    box.innerHTML = '';
    if (!state.pdf || !state.pdf.getOutline) return;
    let outline = [];
    try { outline = await state.pdf.getOutline() || []; } catch (_) {}
    if (state.currentPaper && state.currentPaper.outline && state.currentPaper.outline.length) {
      outline = state.currentPaper.outline;
    }
    if (!outline.length) {
      box.innerHTML = '<div class="nav-empty">该 PDF 没有目录</div>';
      return;
    }
    const flat = [];
    function walk(items, depth) {
      (items || []).forEach((it) => {
        flat.push({ title: it.title, dest: it.dest, depth: depth });
        if (it.items && it.items.length) walk(it.items, depth + 1);
      });
    }
    walk(outline, 0);
    if (state.currentPaper && !state.currentPaper.outline) {
      state.currentPaper.outline = flat.map((x) => ({ title: x.title, dest: x.dest, depth: x.depth }));
      await window.api.saveOutline(state.currentKey, state.currentPaper.outline);
    }
    flat.forEach((it) => {
      const div = document.createElement('div');
      div.className = 'outline-item depth-' + Math.min(it.depth, 2);
      div.textContent = it.title;
      div.addEventListener('click', async () => {
        try {
          const dest = await state.pdf.getDestination(it.dest);
          if (!dest || !dest[0]) return;
          const idx = await state.pdf.getPageIndex(dest[0]);
          await gotoPage(idx + 1);
          document.querySelectorAll('.outline-item').forEach((n) => n.classList.remove('active'));
          div.classList.add('active');
        } catch (_) {}
      });
      box.appendChild(div);
    });
  }

  /* ---------------- 划词 → 固定问答输入框 ---------------- */

  function pageNumberOfNode(node) {
    let el = node && (node.nodeType === 1 ? node : node.parentElement);
    while (el) {
      if (el.classList && el.classList.contains('pdf-page')) {
        return parseInt(el.dataset.page, 10) || state.page;
      }
      el = el.parentElement;
    }
    return state.page;
  }

  function pageTextOfNode(node) {
    let el = node && (node.nodeType === 1 ? node : node.parentElement);
    while (el) {
      if (el.classList && el.classList.contains('pdf-page')) {
        const v = state.pageViews[parseInt(el.dataset.page, 10) - 1];
        if (v && v.text) return v.text;
      }
      el = el.parentElement;
    }
    const near = state.pageViews.slice(Math.max(0, state.page - 2), state.page + 1);
    return near.map((v) => v.text).filter(Boolean).join(' ');
  }

  /* ---- 文本层选区重建：PDF.js 把每个字形拆成独立 span，
         selection.toString() 会在 span 间插空格、并带入重叠的公式字符。
         这里按选中字形的位置重建连续的原文。 ---- */

  function isCJK(ch) { return /[\u3400-\u9fff\uf900-\ufaff]/.test(String(ch || '')); }

  // 把按字形切分的片段拼成自然文本：中文之间不留空格，英文按空格分词。
  function joinPdfText(parts) {
    let out = '';
    (parts || []).forEach((raw) => {
      const s = String(raw || '');
      if (!s) return;
      if (!out) { out = s; return; }
      const a = out.slice(-1);
      const b = s.charAt(0);
      const gap = !isCJK(a) && !isCJK(b) && !/[，。、；：！？,.!?;:)\]》）]/.test(a) && !/^[，。、；：！？,.!?;:(\[《（]/.test(b);
      out += gap ? (' ' + s) : s;
    });
    return out.replace(/[ \t]{2,}/g, ' ').trim();
  }

  // 用 Range 的矩形框选出真正在选区内的字形 span，按视觉位置重排后拼接。
  function rebuildSelectionText(sel) {
    try {
      const range = sel.getRangeAt(0);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0.5 && r.height > 0.5);
      if (!rects.length) return '';
      const root = range.commonAncestorContainer;
      const rootEl = root && root.nodeType === 1 ? root : (root && root.parentElement);
      const layer = rootEl && (rootEl.closest ? rootEl.closest('.textLayer') : null);
      if (!layer) return '';
      const spans = Array.from(layer.querySelectorAll('span'));
      const picked = [];
      spans.forEach((sp) => {
        const t = sp.textContent || '';
        if (!t.trim()) return;
        const r = sp.getBoundingClientRect();
        if (!r.width || !r.height) return;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = rects.some((q) => cx >= q.left - 1 && cx <= q.right + 1 && cy >= q.top - 1 && cy <= q.bottom + 1);
        if (hit) picked.push({ t: t, x: r.left, y: r.top, r: r.right });
      });
      if (!picked.length) return '';
      picked.sort((a, b) => (Math.abs(a.y - b.y) > 3 ? a.y - b.y : a.x - b.x));
      // 相邻英文片段隔着明显空隙时补空格，中文之间直接相连
      let out = '';
      picked.forEach((p, i) => {
        if (!out) { out = p.t; return; }
        const prev = picked[i - 1];
        const a = out.slice(-1);
        const b = p.t.charAt(0);
        const wideGap = p.x - prev.r > Math.max(3, p.t.length * 2);
        const needSpace = wideGap && !isCJK(a) && !isCJK(b);
        out += (needSpace ? ' ' : '') + p.t;
      });
      return out.replace(/[ \t]{2,}/g, ' ').trim();
    } catch (_) {
      return '';
    }
  }

  // 兜底清洗：即便重建失败，也把浏览器 toString 的字间空格和公式碎片清掉
  function cleanSelectionText(raw) {
    const s = String(raw || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();
    const chars = Array.from(s).filter((ch) => ch === ' ' || /[\u3400-\u9fff\uf900-\ufaffa-zA-Z0-9]/.test(ch));
    let out = '';
    chars.forEach((ch) => {
      if (ch === ' ') {
        const prev = out.slice(-1);
        if (prev && !isCJK(prev) && /[a-zA-Z0-9]/.test(prev)) out += ' ';
        return;
      }
      // 中文串里夹着的孤立拉丁字母（公式碎片）丢弃
      if (/[a-zA-Z]/.test(ch) && isCJK(out.slice(-1))) return;
      out += ch;
    });
    return out.replace(/[ \t]{2,}/g, ' ').trim();
  }

  function contextAround(text, pageText) {
    const page = pageText || state.pageText || '';
    const needle = String(text || '').replace(/\s+/g, '').slice(0, 30);
    const compact = page.replace(/\s+/g, '');
    const idx = needle ? compact.indexOf(needle) : -1;
    if (idx < 0) return page.slice(0, 700);
    // 在原始文本里按去空格后的下标回推：直接从 compact 取上下文即可
    const start = Math.max(0, idx - 220);
    return compact.slice(start, start + 800);
  }

  function buildQuestion(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    const termLike = t.length <= 60 && !/[。！？；!?;]/.test(t);
    if (termLike) return '问：什么是「' + t + '」？\n答：';
    return '问：请结合本文解释下面这段话，并讲清其中的专业术语：\n「' + t + '」\n答：';
  }

  // 右键直发：翻译 / 解释各用固定格式，选中后立即发送，不经过输入框。
  function buildDirectQuestion(text, mode) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    if (mode === 'translate') {
      return '请把下面这段论文原文翻译成中文，保留专业术语的准确译法：\n「' + t + '」';
    }
    // explain：贴合论文语境解释，兼顾术语与长段
    return '请结合本文解释下面这段话，并讲清其中的专业术语：\n「' + t + '」';
  }

  async function directAsk(sel, mode) {
    if (!sel || !sel.text) return;
    if (state.loading) { toast('上一条还在生成中'); return; }
    const question = buildDirectQuestion(sel.text, mode);
    const asked = '问：' + question;
    if (state.currentTab !== 'read') switchTab('read');
    // 输入框也填入对应格式，方便用户看到刚才发了什么、继续追问
    $('question-input').value = asked;
    $('question-input').classList.remove('prefilled');
    const short = sel.text.length > 18 ? sel.text.slice(0, 18) + '…' : sel.text;
    return runAsk({
      question: question,
      asked: asked,
      label: (mode === 'translate' ? '译 · ' : '解 · ') + short,
      context: sel.context || contextAround(sel.text, state.pageText),
      passage: sel.text.length > 80,
      mode: mode,
      paperName: state.currentPaper ? state.currentPaper.name : ''
    });
  }

  function onSelection() {
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) return;
      let text = rebuildSelectionText(sel);
      if (!text) text = cleanSelectionText(sel.toString());
      text = cleanSelectionText(text);
      if (!text || text.length > 1200) return;
      if (!/[\u4e00-\u9fa5a-zA-Z]/.test(text)) return;
      const pageText = pageTextOfNode(sel.anchorNode);
      state.pageText = pageText;
      state.lastSelection = {
        text: text,
        page: pageNumberOfNode(sel.anchorNode),
        context: contextAround(text, pageText),
        at: Date.now()
      };
      // 每次划词都按固定格式填入右侧输入框；未发送时重新划词会直接替换旧文本。
      const box = $('question-input');
      box.value = buildQuestion(text);
      box.classList.add('prefilled');
      if (state.currentTab !== 'read') switchTab('read');
    }, 40);
  }

  function sendQuestion() {
    const raw = $('question-input').value.trim();
    if (!raw) { toast('输入框是空的，先在 PDF 里选中文字'); return; }
    if (state.loading) { toast('上一条还在生成中'); return; }
    const q = raw.replace(/^\s*问[：:]\s*/, '').replace(/\n*\s*答[：:]\s*$/, '').trim();
    if (!q) { toast('问题内容为空'); return; }
    const sel = state.lastSelection;
    const fresh = sel && Date.now() - sel.at < 10 * 60 * 1000;
    const fromSelection = !!(fresh && q.indexOf(sel.text.slice(0, Math.min(20, sel.text.length))) >= 0);
    const context = fromSelection ? sel.context : contextAround(q);
    const passage = fromSelection && sel.text.length > 80;
    $('question-input').value = '';
    $('question-input').classList.remove('prefilled');
    runAsk({
      question: q,
      asked: raw,
      context: context,
      passage: passage,
      paperName: state.currentPaper ? state.currentPaper.name : ''
    });
  }

  /* ---------------- 解读流程 ---------------- */

  async function runAsk(opts) {
    state.loading = true;
    $('btn-send').disabled = true;

    const isFollow = !opts.mode && !!(state.current && state.current.answer && !opts.passage &&
      !/^(什么是|解释一下|解释|请|what is)/i.test(opts.question || ''));

    if (isFollow) {
      const qDiv = document.createElement('div');
      qDiv.className = 'chat-item';
      qDiv.innerHTML = '<div class="chat-q">你：' + escapeHtml(opts.question) + '</div>' +
        '<div class="chat-a loading">思考中</div>';
      $('chat').appendChild(qDiv);
      $('read-scroll').scrollTop = $('read-scroll').scrollHeight;
    } else {
      const item = {
        term: opts.label || opts.question,
        context: opts.context || '',
        answer: '',
        history: [],
        createdAt: Date.now(),
        asked: opts.asked || '',
        paperKey: state.currentKey || 'manual::手动查询',
        paperName: opts.paperName || (state.currentPaper ? state.currentPaper.name : '手动查询')
      };
      state.current = item;
      $('empty-state').classList.add('hidden');
      $('term-block').classList.remove('hidden');
      $('term-title').textContent = item.term;
      $('term-meta').textContent = '本篇 · ' + nowText(item.createdAt);
      if (opts.asked) {
        $('asked-question').textContent = opts.asked;
        $('asked-question').classList.remove('hidden');
      } else $('asked-question').classList.add('hidden');
      if (item.context) {
        $('context-box').classList.remove('hidden');
        $('context-text').textContent = item.context;
      } else {
        $('context-box').classList.add('hidden');
      }
      $('answer').innerHTML = '<span style="color:#888780">正在解读…</span>';
      $('chat').innerHTML = '';
    }

    const res = await window.api.askAI({
      question: opts.question,
      context: opts.context || '',
      passage: !!opts.passage,
      mode: opts.mode || '',
      term: state.current ? state.current.term : '',
      hasAnswer: !!(state.current && state.current.answer),
      history: state.current ? state.current.history || [] : [],
      paperName: opts.paperName || (state.currentPaper ? state.currentPaper.name : '')
    });

    state.loading = false;
    $('btn-send').disabled = false;

    if (!res.ok) {
      if (isFollow && $('chat').lastChild) {
        const a = $('chat').lastChild.querySelector('.chat-a');
        if (a) { a.classList.remove('loading'); a.innerHTML = '<span style="color:#a32d2d">' + escapeHtml(res.error) + '</span>'; }
      } else {
        $('answer').innerHTML = '<p style="color:#a32d2d">' + escapeHtml(res.error) + '</p>';
      }
      return;
    }

    if (isFollow) {
      state.current.history.push({ q: opts.question, a: res.answer, ts: Date.now() });
      $('asked-question').textContent = '问：' + opts.question;
      const a = $('chat').lastChild.querySelector('.chat-a');
      if (a) { a.classList.remove('loading'); a.innerHTML = renderMarkdown(res.answer); }
    } else {
      state.current.term = res.term || state.current.term;
      state.current.answer = res.answer;
      $('term-title').textContent = state.current.term;
      $('answer').innerHTML = renderMarkdown(res.answer);
    }
    saveCurrentTerm();
    switchTab('read');
    updateTermCount();
  }

  function saveCurrentTerm() {
    const item = state.current;
    if (!item || !item.answer) return;
    const key = item.paperKey || 'manual::手动查询';
    if (!state.terms[key]) state.terms[key] = { title: item.paperName || '手动查询', items: [] };
    const paper = state.terms[key];
    const record = {
      term: item.term,
      context: item.context || '',
      answer: item.answer,
      history: item.history || [],
      createdAt: item.createdAt || Date.now(),
      asked: item.asked || ''
    };
    const idx = paper.items.findIndex((x) => x.term === item.term);
    if (idx >= 0) paper.items[idx] = record;
    else paper.items.unshift(record);
    window.api.saveTerms(state.terms);
  }

  function updateTermCount() {
    let n = 0;
    Object.values(state.terms).forEach((p) => { n += (p.items || []).length; });
    $('term-count').textContent = n;
  }

  /* ---------------- 术语表 ---------------- */

  function renderTerms() {
    const kw = ($('search-input').value || '').trim().toLowerCase();
    const box = $('terms-list');
    box.innerHTML = '';
    let total = 0;
    Object.keys(state.terms).forEach((key) => {
      const paper = state.terms[key];
      const items = (paper.items || []).filter((it) =>
        !kw || (it.term + ' ' + it.answer + ' ' + (it.context || '')).toLowerCase().includes(kw));
      if (!items.length) return;
      total += items.length;
      const head = document.createElement('div');
      head.className = 'paper-title';
      head.style.cssText = 'font-size:11px;color:var(--ink-3);margin:12px 0 6px;word-break:break-all';
      head.textContent = paper.title || '手动查询';
      box.appendChild(head);
      items.forEach((it) => {
        const row = document.createElement('div');
        row.className = 'term-row';
        row.innerHTML = '<div class="term-row-title">' + escapeHtml(it.term) + '</div>' +
          '<div class="term-row-excerpt">' + escapeHtml(it.answer.replace(/[#*`]/g, '').replace(/\s+/g, ' ').slice(0, 90)) + '…</div>' +
          '<div class="term-row-date">' + nowText(it.createdAt) +
          (it.history && it.history.length ? ' · ' + it.history.length + ' 条追问' : '') + '</div>';
        row.addEventListener('click', () => {
          state.current = {
            term: it.term, context: it.context || '', answer: it.answer,
            history: it.history || [], createdAt: it.createdAt,
            paperKey: key, paperName: paper.title || ''
          };
          switchTab('read');
          $('empty-state').classList.add('hidden');
          $('term-block').classList.remove('hidden');
          $('term-title').textContent = it.term;
          $('term-meta').textContent = '已收藏 · ' + nowText(it.createdAt);
          if (it.asked) {
            $('asked-question').textContent = it.asked;
            $('asked-question').classList.remove('hidden');
          } else $('asked-question').classList.add('hidden');
          if (it.context) {
            $('context-box').classList.remove('hidden');
            $('context-text').textContent = it.context;
          } else $('context-box').classList.add('hidden');
          $('answer').innerHTML = renderMarkdown(it.answer);
          $('chat').innerHTML = '';
          (it.history || []).forEach((h) => {
            const div = document.createElement('div');
            div.className = 'chat-item';
            div.innerHTML = '<div class="chat-q">你：' + escapeHtml(h.q) + '</div>' +
              '<div class="chat-a">' + renderMarkdown(h.a) + '</div>';
            $('chat').appendChild(div);
          });
        });
        box.appendChild(row);
      });
    });
    if (!total) box.innerHTML = '<div class="no-result">' + (kw ? '没有匹配的术语' : '还没有收藏的术语') + '</div>';
  }

  async function exportTerms(fmt) {
    const date = new Date().toISOString().slice(0, 10);
    if (fmt === 'csv') {
      const rows = [['论文', '术语', '原文', '解读', '追问', '时间']];
      Object.values(state.terms).forEach((paper) => {
        (paper.items || []).forEach((it) => rows.push([
          paper.title || '', it.term, it.context || '',
          it.answer.replace(/\s+/g, ' '),
          (it.history || []).map((h) => h.q + ' => ' + h.a.replace(/\s+/g, ' ')).join(' | '),
          nowText(it.createdAt)
        ]));
      });
      const csv = '\ufeff' + rows.map((r) => r.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(',')).join('\r\n');
      await window.api.exportFile('论文术语表_' + date + '.csv', csv, 'csv');
    } else {
      const lines = ['# 论文术语表', '', '导出时间：' + nowText(Date.now()), ''];
      Object.values(state.terms).forEach((paper) => {
        lines.push('## ' + (paper.title || '手动查询'), '');
        (paper.items || []).forEach((it) => {
          lines.push('### ' + it.term, '');
          if (it.context) lines.push('> ' + it.context.replace(/\n/g, ' '), '');
          lines.push(it.answer, '');
          (it.history || []).forEach((h) => lines.push('- 追问：' + h.q, '  - ' + h.a.replace(/\n/g, ' ')));
          lines.push('');
        });
      });
      await window.api.exportFile('论文术语表_' + date + '.md', lines.join('\n'), 'md');
    }
    toast('已导出');
  }

  /* ---------------- 批注 ---------------- */

  function noteTitleOf(key) {
    if (key === state.currentKey && state.currentPaper) return state.currentPaper.name;
    if (state.terms[key] && state.terms[key].title) return state.terms[key].title;
    if (key && key.indexOf('manual::') === 0) return '未指定论文';
    return key || '未指定论文';
  }

  function renderNotePaperSelect(preferKey) {
    const sel = $('note-paper');
    if (!sel) return;
    const keys = new Set();
    Object.keys(state.annotations).forEach((k) => {
      if ((state.annotations[k] || []).length) keys.add(k);
    });
    if (state.currentKey) keys.add(state.currentKey);
    if (!keys.size) keys.add('manual::未指定论文');
    const want = preferKey || sel.value;
    const current = want && keys.has(want) ? want : (state.currentKey && keys.has(state.currentKey) ? state.currentKey : Array.from(keys)[0]);
    sel.innerHTML = Array.from(keys).map((k) =>
      '<option value="' + escapeHtml(k) + '">' + escapeHtml(noteTitleOf(k)) + '</option>').join('');
    sel.value = current;
  }

  function saveNotes() {
    return window.api.saveAnnotations(state.annotations);
  }

  function renderNotes() {
    const box = $('notes-list');
    if (!box) return;
    let all = 0;
    Object.values(state.annotations).forEach((list) => { all += (list || []).length; });
    $('note-count').textContent = all;
    const key = $('note-paper').value;
    const list = (state.annotations[key] || []).slice();
    if (!list.length) {
      box.innerHTML = '<div class="no-result">这篇论文还没有批注。<br>选中文字后点「批注所选」，或直接点「新建批注」。</div>';
      return;
    }
    box.innerHTML = list.map((n) => {
      const editing = state.editingNote === n.id;
      return '<div class="note-card" data-id="' + escapeHtml(n.id) + '">' +
        '<div class="note-head"><span>第 ' + (n.page || '—') + ' 页 · ' + nowText(n.updatedAt || n.createdAt) + '</span>' +
        '<a data-jump="' + escapeHtml(n.id) + '">跳转</a></div>' +
        (n.quote ? '<div class="note-quote">' + escapeHtml(n.quote.length > 220 ? n.quote.slice(0, 220) + '…' : n.quote) + '</div>' : '') +
        (editing
          ? '<textarea class="note-edit">' + escapeHtml(n.text || '') + '</textarea>' +
            '<div class="note-actions"><button data-save="' + escapeHtml(n.id) + '">保存</button>' +
            '<button data-cancel="' + escapeHtml(n.id) + '">取消</button></div>'
          : '<div class="note-text">' + escapeHtml(n.text || '（空批注）') + '</div>' +
            '<div class="note-actions"><button data-edit="' + escapeHtml(n.id) + '">编辑</button>' +
            '<button class="danger" data-del="' + escapeHtml(n.id) + '">删除</button></div>') +
        '</div>';
    }).join('');
  }

  async function createNote(quote, page) {
    const key = state.currentKey || 'manual::未指定论文';
    if (!state.annotations[key]) state.annotations[key] = [];
    const note = {
      id: 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      page: page || state.page || 0,
      quote: String(quote || '').slice(0, 1200),
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    state.annotations[key].unshift(note);
    state.editingNote = note.id;
    await saveNotes();
    renderNotePaperSelect(key);
    renderNotes();
    switchTab('notes');
    const ta = $('notes-list').querySelector('.note-edit');
    if (ta) ta.focus();
  }

  function bindNotesEvents() {
    $('note-paper').addEventListener('change', () => { state.editingNote = null; renderNotes(); });
    $('btn-note-new').addEventListener('click', () => createNote('', state.page));
    $('btn-annotate').addEventListener('click', () => {
      if (!state.lastSelection) { toast('请先在 PDF 里选中一段文字'); return; }
      createNote(state.lastSelection.text, state.lastSelection.page);
    });
    const box = $('notes-list');
    box.addEventListener('click', async (e) => {
      const t = e.target;
      const key = $('note-paper').value;
      const list = state.annotations[key] || [];
      const action = ['save', 'cancel', 'edit', 'del', 'jump'].find((a) => t.closest('[data-' + a + ']'));
      if (!action) return;
      const id = t.closest('[data-' + action + ']').getAttribute('data-' + action);
      const note = list.find((n) => n.id === id);
      if (!note) return;
      if (action === 'edit') { state.editingNote = id; renderNotes(); return; }
      if (action === 'cancel') { state.editingNote = null; renderNotes(); return; }
      if (action === 'save') {
        const card = t.closest('.note-card');
        const ta = card && card.querySelector('.note-edit');
        note.text = ta ? ta.value : note.text;
        note.updatedAt = Date.now();
        state.editingNote = null;
        await saveNotes();
        renderNotes();
        toast('批注已保存');
        return;
      }
      if (action === 'del') {
        if (!confirm('确定删除这条批注？')) return;
        state.annotations[key] = list.filter((n) => n.id !== id);
        if (state.editingNote === id) state.editingNote = null;
        await saveNotes();
        renderNotePaperSelect(key);
        renderNotes();
        return;
      }
      if (action === 'jump') {
        if (note.page && note.page <= state.total) gotoPage(note.page);
        else toast('这条批注没有记录页码');
      }
    });
  }

  async function exportNotes() {
    const date = new Date().toISOString().slice(0, 10);
    const lines = ['# 论文批注', '', '导出时间：' + nowText(Date.now()), ''];
    let count = 0;
    Object.keys(state.annotations).forEach((key) => {
      const list = state.annotations[key] || [];
      if (!list.length) return;
      lines.push('## ' + noteTitleOf(key), '');
      list.forEach((n) => {
        count++;
        lines.push('### 第 ' + (n.page || '—') + ' 页 · ' + nowText(n.updatedAt || n.createdAt), '');
        if (n.quote) lines.push('> ' + n.quote.replace(/\n/g, ' '), '');
        lines.push(n.text || '（空批注）', '');
      });
    });
    if (!count) { toast('还没有批注可导出'); return; }
    await window.api.exportFile('论文批注_' + date + '.md', lines.join('\n'), 'md');
    toast('已导出批注');
  }

  /* ---------------- 设置 ---------------- */

  function openSettings(focusMentor) {
    fillProviderSelect('cfg-provider', state.config.provider);
    applyProvider('cfg', $('cfg-provider').value);
    if (state.config.baseUrl) $('cfg-base').value = state.config.baseUrl;
    if (state.config.model) $('cfg-model').value = state.config.model;
    $('cfg-key').value = state.config.apiKey || '';
    clearApiResult('cfg');
    $('cfg-mentor-name').value = state.config.mentorName || '';
    $('cfg-mentor-field').value = state.config.mentorField || '';
    $('cfg-mentor-note').value = state.config.mentorNote || '';
    state.config.paperDirs = (state.workspaces || []).map((s) => s.dir);
    renderFolderChips('cfg-folders', state.config.paperDirs, async () => {
      const want = (state.config.paperDirs || []).slice();
      const have = new Set((state.workspaces || []).map((s) => normPath(s.dir)));
      // 这里只做提示：增删工作空间请用主界面的「＋ 论文文件夹」和「×」按钮
      if (want.some((d) => !have.has(normPath(d)))) {
        $('cfg-status').textContent = '新增文件夹请用主界面的「＋ 论文文件夹」按钮；此处移除不会解除工作空间。';
      }
    });
    $('cfg-status').textContent = '';
    $('settings-mask').classList.remove('hidden');
    if (focusMentor) {
      const group = $('cfg-mentor-group');
      if (group) group.scrollIntoView({ block: 'center' });
      setTimeout(() => $('cfg-mentor-name').focus(), 60);
    }
  }

  // 在学习路线区显示当前导师定制方向，让 AI 依据可见
  function renderMentorLine() {
    const box = $('mentor-line');
    if (!box) return;
    const name = state.config.mentorName || '';
    const field = state.config.mentorField || '';
    const note = state.config.mentorNote || '';
    if (!name && !field && !note) { box.classList.add('hidden'); return; }
    const parts = [];
    if (name) parts.push('导师 ' + name);
    if (field) parts.push(field);
    if (note) parts.push(note);
    box.textContent = '定制依据：' + parts.join(' · ');
    box.classList.remove('hidden');
  }

  function bindSettingsEvents() {
    bindProvider('cfg');
    bindApiTools('cfg');
    $('btn-settings').addEventListener('click', () => openSettings(false));
    $('btn-mentor').addEventListener('click', () => openSettings(true));
    $('btn-close-cfg').addEventListener('click', () => $('settings-mask').classList.add('hidden'));
    $('btn-save-cfg').addEventListener('click', async () => {
      state.config.apiKey = $('cfg-key').value.trim();
      const providerId = $('cfg-provider') ? $('cfg-provider').value : 'deepseek';
      const p = (state.presets || []).find((x) => x.id === providerId) || {};
      state.config.provider = providerId;
      state.config.protocol = p.protocol || 'openai';
      state.config.baseUrl = $('cfg-base').value.trim() || 'https://api.deepseek.com';
      state.config.model = $('cfg-model').value.trim() || 'deepseek-chat';
      const nextProfile = {
        mentorName: $('cfg-mentor-name').value.trim(),
        mentorField: $('cfg-mentor-field').value.trim(),
        mentorNote: $('cfg-mentor-note').value.trim()
      };
      const profileChanged =
        nextProfile.mentorName !== (state.config.mentorName || '') ||
        nextProfile.mentorField !== (state.config.mentorField || '') ||
        nextProfile.mentorNote !== (state.config.mentorNote || '');
      Object.assign(state.config, nextProfile);
      state.config.setupDone = true;
      await window.api.saveConfig(state.config);
      $('settings-mask').classList.add('hidden');
      renderMentorLine();
      if (profileChanged && state.activeSpace) {
        toast('导师资料已更新，正在按新方向重新定制路线…');
        await updateRoute(true, { force: true });
      } else {
        toast('设置已保存');
      }
    });
    $('btn-setup-again').addEventListener('click', () => {
      $('settings-mask').classList.add('hidden');
      showSetup(1);
    });
  }

  /* ---------------- 阅读区右键菜单 ---------------- */

  function selectionAtPointer() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return null;
    let text = rebuildSelectionText(sel);
    if (!text) text = cleanSelectionText(sel.toString());
    text = cleanSelectionText(text);
    if (!text || !/[\u4e00-\u9fa5a-zA-Z]/.test(text)) return null;
    const pageText = pageTextOfNode(sel.anchorNode);
    state.pageText = pageText;
    state.lastSelection = {
      text: text,
      page: pageNumberOfNode(sel.anchorNode),
      context: contextAround(text, pageText),
      at: Date.now()
    };
    const box = $('question-input');
    box.value = buildQuestion(text);
    box.classList.add('prefilled');
    return state.lastSelection;
  }

  function hideContextMenu() { $('ctx-menu').classList.add('hidden'); }

  function showContextMenu(e) {
    const menu = $('ctx-menu');
    const sel = selectionAtPointer();
    if (!sel) { menu.classList.add('hidden'); return; }
    $('ctx-title').textContent = sel.text.length > 26 ? sel.text.slice(0, 26) + '…' : sel.text;
    const pw = window.innerWidth;
    const ph = window.innerHeight;
    menu.style.left = Math.min(e.clientX, pw - 180) + 'px';
    menu.style.top = Math.min(e.clientY, ph - 220) + 'px';
    menu.classList.remove('hidden');
    if (state.currentTab !== 'read') switchTab('read');
  }

  function bindContextMenu() {
    const container = $('pages-container');
    container.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showContextMenu(e);
    });
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('#ctx-menu')) hideContextMenu();
    });
    window.addEventListener('scroll', hideContextMenu, true);
    $('ctx-menu').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-ctx]');
      if (!btn) return;
      const action = btn.dataset.ctx;
      hideContextMenu();
      const sel = state.lastSelection;
      if (!sel) return;
      if (action === 'note') createNote(sel.text, sel.page);
      else if (action === 'copy') { await window.api.copyText(sel.text); toast('原文已复制'); }
      else if (action === 'translate' || action === 'explain') {
        toast(action === 'translate' ? '正在翻译所选内容…' : '正在解释所选内容…');
        await directAsk(sel, action);
      }
      else if (action === 'ask') {
        if (state.currentTab !== 'read') switchTab('read');
        $('question-input').focus();
      }
    });
  }

  /* ---------------- 事件 ---------------- */

  function bindEvents() {
    bindPlanEvents();
    bindSetupEvents();
    bindSettingsEvents();
    bindNotesEvents();
    bindContextMenu();

    $('btn-add-space').addEventListener('click', addWorkspaceFlow);
    $('space-add').addEventListener('click', addWorkspaceFlow);
    $('space-remove').addEventListener('click', removeWorkspaceFlow);
    $('space-select').addEventListener('change', (e) => switchWorkspaceFlow(e.target.value));

    document.querySelectorAll('.nav-tab').forEach((t) => t.addEventListener('click', () => {
      state.navView = t.dataset.view;
      document.querySelectorAll('.nav-tab').forEach((x) => x.classList.toggle('active', x === t));
      $('view-plan').classList.toggle('active', state.navView === 'plan');
      $('view-library').classList.toggle('active', state.navView === 'library');
    }));
    document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

    if (window.api.onMenuAction) {
      window.api.onMenuAction((action) => {
        if (action === 'import') pickPapers();
        else if (action === 'folder') addWorkspaceFlow();
        else if (action === 'export-md') exportTerms('md');
        else if (action === 'export-csv') exportTerms('csv');
        else if (action === 'export-notes') exportNotes();
        else if (action === 'setup') showSetup(1);
        else if (action === 'route-update') updateRoute(true);
        else if (action === 'reload') window.location.reload();
        else if (action === 'zoom-in') applyZoom(state.scale + 0.15);
        else if (action === 'zoom-out') applyZoom(state.scale - 0.15);
      });
    }

    $('btn-open').addEventListener('click', pickPapers);
    $('paper-switch').addEventListener('change', async (e) => {
      const paper = state.papers.find((p) => p.key === e.target.value);
      if (paper) await openPaper(paper);
    });
    $('btn-prev').addEventListener('click', () => gotoPage(state.page - 1));
    $('btn-next').addEventListener('click', () => gotoPage(state.page + 1));
    $('btn-zoom-in').addEventListener('click', () => applyZoom(state.scale + 0.15));
    $('btn-zoom-out').addEventListener('click', () => applyZoom(state.scale - 0.15));
    $('page-num').addEventListener('change', (e) => gotoPage(parseInt(e.target.value, 10) || 1));

    let scrollTick = false;
    $('pdf-scroll').addEventListener('scroll', () => {
      if (scrollTick) return;
      scrollTick = true;
      requestAnimationFrame(() => { scrollTick = false; updatePageOnScroll(); });
    });

    // 窗口尺寸变化会改变可用宽度，需重算 fitScale，否则页面超宽会被裁
    let resizeTimer = null;
    let lastFitW = 0;
    window.addEventListener('resize', () => {
      if (!state.pdf) return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(async () => {
        const availW = Math.max(320, $('pdf-scroll').clientWidth - 40);
        // 宽度变化很小就跳过，避免无谓重建
        if (lastFitW && Math.abs(availW - lastFitW) < 30) return;
        lastFitW = availW;
        const cur = state.page;
        resetPages();
        await buildPageShells();
        gotoPage(cur);
      }, 220);
    });

    $('pages-container').addEventListener('mouseup', onSelection);

    $('btn-pdf-retry').addEventListener('click', async () => {
      if (state.currentPaper) await openPaper(state.currentPaper);
    });
    $('btn-pdf-external').addEventListener('click', async () => {
      if (!state.currentPaper) return;
      await window.api.openExternal(state.currentPaper.path);
      toast('已调用系统程序打开原件');
    });

    $('btn-send').addEventListener('click', sendQuestion);
    $('question-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendQuestion(); }
    });
    $('question-input').addEventListener('input', () => {
      $('question-input').classList.remove('prefilled');
    });

    $('search-input').addEventListener('input', renderTerms);
    $('btn-export-md').addEventListener('click', () => exportTerms('md'));
    $('btn-export-csv').addEventListener('click', () => exportTerms('csv'));
    $('btn-note-export').addEventListener('click', exportNotes);
  }

  async function init() {
    const data = await window.api.getData();
    state.papers = data.library.papers || [];
    state.terms = data.terms || {};
    state.config = data.config || {};
    state.presets = data.presets || [];
    state.route = data.route && data.route.groups ? data.route : { groups: [], roots: [], updatedAt: 0, total: 0 };
    state.annotations = data.annotations || {};
    state.read = new Set((data.progress && data.progress.read) || []);
    state.workspaces = data.workspaces || [];
    state.activeSpace = data.activeSpace || '';
    if (state.route.groups.length) state.openGroups.add(state.route.groups[0].key);

    bindEvents();
    renderWorkspaceSelect();
    updateRouteSummary();
    renderPlan();
    renderPapers();
    updateTermCount();
    renderNotePaperSelect();
    renderNotes();

    const needSetup = !state.config.apiKey || !state.workspaces.length || !state.config.setupDone;
    if (needSetup) showSetup(state.config.apiKey ? 2 : 1);
    else if (!state.route.groups.length) await updateRoute(false);

    if (state.papers.length) {
      const last = state.papers.slice().sort((a, b) => (b.lastOpenAt || b.addedAt) - (a.lastOpenAt || a.addedAt))[0];
      await openPaper(last);
    }
  }

  init();
})();
