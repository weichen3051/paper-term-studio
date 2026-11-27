// 论文术语解读助手 - 侧栏逻辑

(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const STORE = { terms: 'terms', cache: 'cache', settings: 'settings' };

  const state = {
    terms: {},
    settings: {},
    current: null,
    loading: false,
    pageText: ''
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

  function paperKeyOf(url, title) {
    if (!url) return 'manual::' + (title || '手动输入');
    try {
      const u = new URL(url);
      return u.hostname + u.pathname;
    } catch (_) {
      return url.slice(0, 120);
    }
  }

  function nowText(ts) {
    const d = new Date(ts || Date.now());
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' +
      String(d.getMinutes()).padStart(2, '0');
  }

  let toastTimer = null;
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
  }

  async function loadAll() {
    const data = await chrome.storage.local.get([STORE.terms, STORE.settings]);
    state.terms = data[STORE.terms] || {};
    state.settings = data[STORE.settings] || {};
    const session = await chrome.storage.session.get('pageText');
    state.pageText = session.pageText || '';
  }

  function cfg() {
    const base = (typeof DEEPSEEK_CONFIG !== 'undefined') ? DEEPSEEK_CONFIG : {};
    return {
      apiKey: state.settings.apiKey || base.apiKey || '',
      baseUrl: state.settings.baseUrl || base.baseUrl || 'https://api.deepseek.com',
      model: state.settings.model || base.model || 'deepseek-chat'
    };
  }

  /* ---------------- 渲染 ---------------- */

  function renderTerm(item, metaText) {
    $('empty-state').classList.add('hidden');
    $('term-block').classList.remove('hidden');
    $('term-title').textContent = item.term;
    $('term-meta').textContent = metaText || ('本篇 · ' + nowText(item.createdAt));
    if (item.context) {
      $('term-context').classList.remove('hidden');
      $('context-text').textContent = item.context;
    } else {
      $('term-context').classList.add('hidden');
    }
    $('answer').innerHTML = '<span style="color:#888780">正在结合本页面内容解读…</span>';
    $('chat').innerHTML = '';
    (item.history || []).forEach((h) => appendChat(h.q, h.a));
    $('read-scroll').scrollTop = 0;
  }

  function appendChat(q, a) {
    const div = document.createElement('div');
    div.className = 'chat-item';
    div.innerHTML = '<div class="chat-q">你：' + escapeHtml(q) + '</div>' +
      '<div class="chat-a">' + renderMarkdown(a) + '</div>';
    $('chat').appendChild(div);
  }

  function renderAnswer(answer) {
    $('answer').innerHTML = renderMarkdown(answer);
    $('read-scroll').scrollTop = 0;
  }

  function setLoading(on) {
    state.loading = on;
    $('btn-send').disabled = on;
    if (on) $('answer').classList.add('loading');
    else $('answer').classList.remove('loading');
  }

  function updateTermCount() {
    let n = 0;
    Object.values(state.terms).forEach((p) => { n += (p.items || []).length; });
    $('term-count').textContent = n;
  }

  function saveTerm(item) {
    if (!item.answer) return;
    const pk = item.paperKey;
    if (!state.terms[pk]) {
      state.terms[pk] = {
        title: item.paperTitle || '手动输入',
        url: item.url || '',
        updatedAt: Date.now(),
        items: []
      };
    }
    const paper = state.terms[pk];
    paper.updatedAt = Date.now();
    const record = {
      term: item.term,
      context: item.context || '',
      answer: item.answer,
      history: item.history || [],
      createdAt: item.createdAt || Date.now()
    };
    const existing = paper.items.findIndex((x) => x.term === item.term);
    if (existing >= 0) paper.items[existing] = record;
    else paper.items.unshift(record);
    chrome.storage.local.set({ [STORE.terms]: state.terms });
    updateTermCount();
  }

  /* ---------------- 提问 ---------------- */

  async function ask(question) {
    if (!question) return;
    if (state.loading) { toast('上一条还在生成中'); return; }

    if (state.current && state.current.answer) {
      setLoading(true);
      const qDiv = document.createElement('div');
      qDiv.className = 'chat-item';
      qDiv.innerHTML = '<div class="chat-q">你：' + escapeHtml(question) + '</div>' +
        '<div class="chat-a loading">思考中</div>';
      $('chat').appendChild(qDiv);
      $('chat').scrollTop = $('chat').scrollHeight;

      const res = await chrome.runtime.sendMessage({
        type: 'ask:auto',
        question: question,
        term: state.current.term,
        hasAnswer: true,
        history: state.current.history || [],
        context: state.current.context || '',
        pageText: state.pageText
      });

      setLoading(false);
      if (!res || !res.ok) {
        qDiv.querySelector('.chat-a').classList.remove('loading');
        qDiv.querySelector('.chat-a').innerHTML =
          '<span style="color:#a32d2d">' + escapeHtml((res && res.error) || '请求失败') + '</span>';
        return;
      }
      if (res.mode === 'term') {
        // 后台识别为"什么是XX"：按新术语处理
        const item = {
          term: res.term,
          context: '',
          paperKey: state.current.paperKey,
          paperTitle: state.current.paperTitle,
          url: state.current.url,
          answer: res.answer,
          history: [],
          createdAt: Date.now()
        };
        state.current = item;
        renderTerm(item);
        renderAnswer(res.answer);
        saveTerm(item);
      } else {
        state.current.history.push({ q: question, a: res.answer, ts: Date.now() });
        qDiv.querySelector('.chat-a').classList.remove('loading');
        qDiv.querySelector('.chat-a').innerHTML = renderMarkdown(res.answer);
        saveTerm(state.current);
      }
      return;
    }

    // 没有当前解读：直接当新术语查
    const item = {
      term: question,
      context: '',
      paperKey: 'manual::手动输入',
      paperTitle: '',
      url: '',
      answer: '',
      history: [],
      createdAt: Date.now()
    };
    state.current = item;
    renderTerm(item, '手动查询 · ' + nowText(item.createdAt));
    setLoading(true);
    const res = await chrome.runtime.sendMessage({
      type: 'ask:auto',
      question: question,
      pageText: state.pageText
    });
    setLoading(false);
    if (!res || !res.ok) {
      $('answer').innerHTML = '<p style="color:#a32d2d">' +
        escapeHtml((res && res.error) || '请求失败') + '</p>';
      return;
    }
    item.term = res.term;
    item.answer = res.answer;
    $('term-title').textContent = item.term;
    renderAnswer(res.answer);
    saveTerm(item);
  }

  /* ---------------- 划词广播 ---------------- */

  function applySelection(payload, withAnswer) {
    if (!payload || !payload.text) return;
    switchTab('read');
    const item = {
      term: payload.term || payload.text,
      context: payload.context || '',
      paperKey: paperKeyOf(payload.url, payload.title),
      paperTitle: payload.title || '',
      url: payload.url || '',
      answer: withAnswer ? payload.answer : '',
      history: [],
      createdAt: payload.ts || Date.now()
    };
    state.current = item;
    renderTerm(item);
    if (withAnswer) {
      item.answer = payload.answer;
      renderAnswer(payload.answer);
      saveTerm(item);
    }
  }

  /* ---------------- 术语表 ---------------- */

  function renderTermsList(keyword) {
    const kw = (keyword || '').trim().toLowerCase();
    const box = $('terms-list');
    box.innerHTML = '';
    let total = 0;
    const groups = Object.keys(state.terms).map((k) => ({ key: k, data: state.terms[k] }))
      .sort((a, b) => (b.data.updatedAt || 0) - (a.data.updatedAt || 0));

    groups.forEach((g) => {
      const paper = g.data;
      const items = (paper.items || []).filter((it) => {
        if (!kw) return true;
        return (it.term + ' ' + it.answer + ' ' + (it.context || '')).toLowerCase().includes(kw);
      });
      if (!items.length) return;
      total += items.length;
      const group = document.createElement('div');
      group.className = 'paper-group';
      const title = document.createElement('div');
      title.className = 'paper-title';
      title.textContent = paper.title || paper.url || '手动输入';
      group.appendChild(title);

      items.forEach((it) => {
        const row = document.createElement('div');
        row.className = 'term-row';
        row.innerHTML =
          '<div class="term-row-title">' + escapeHtml(it.term) + '</div>' +
          '<div class="term-row-excerpt">' + escapeHtml(
            it.answer.replace(/[#*`]/g, '').replace(/\s+/g, ' ').slice(0, 90)
          ) + '…</div>' +
          '<div class="term-row-date">' + nowText(it.createdAt) +
          (it.history && it.history.length ? ' · ' + it.history.length + ' 条追问' : '') + '</div>';
        row.addEventListener('click', () => {
          state.current = {
            term: it.term,
            context: it.context || '',
            paperKey: g.key,
            paperTitle: paper.title || '',
            url: paper.url || '',
            answer: it.answer,
            history: it.history || [],
            createdAt: it.createdAt
          };
          switchTab('read');
          $('empty-state').classList.add('hidden');
          $('term-block').classList.remove('hidden');
          $('term-title').textContent = it.term;
          $('term-meta').textContent = '已收藏 · ' + nowText(it.createdAt);
          if (it.context) {
            $('term-context').classList.remove('hidden');
            $('context-text').textContent = it.context;
          } else {
            $('term-context').classList.add('hidden');
          }
          renderAnswer(it.answer);
          $('chat').innerHTML = '';
          (it.history || []).forEach((h) => appendChat(h.q, h.a));
        });
        group.appendChild(row);
      });
      box.appendChild(group);
    });

    if (!total) {
      box.innerHTML = '<div class="no-result">' + (kw ? '没有匹配的术语' : '还没有收藏的术语') + '</div>';
    }
  }

  /* ---------------- 导出 ---------------- */

  function downloadFile(name, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportMarkdown() {
    const lines = ['# 论文术语表', '', '导出时间：' + nowText(Date.now()), ''];
    Object.values(state.terms).forEach((paper) => {
      lines.push('## ' + (paper.title || '手动输入'));
      if (paper.url) lines.push('', '来源：' + paper.url);
      lines.push('');
      (paper.items || []).forEach((it) => {
        lines.push('### ' + it.term, '');
        if (it.context) lines.push('> ' + it.context.replace(/\n/g, ' '), '');
        lines.push(it.answer, '');
        (it.history || []).forEach((h) => {
          lines.push('- 追问：' + h.q);
          lines.push('  - ' + h.a.replace(/\n/g, ' '));
        });
        lines.push('');
      });
    });
    downloadFile('论文术语表_' + new Date().toISOString().slice(0, 10) + '.md',
      lines.join('\n'), 'text/markdown;charset=utf-8');
    toast('已导出 Markdown');
  }

  function exportCsv() {
    const rows = [['论文', '术语', '原文段落', '解读', '追问', '时间']];
    Object.values(state.terms).forEach((paper) => {
      (paper.items || []).forEach((it) => {
        rows.push([
          paper.title || '手动输入',
          it.term,
          it.context || '',
          it.answer.replace(/\s+/g, ' '),
          (it.history || []).map((h) => h.q + ' => ' + h.a.replace(/\s+/g, ' ')).join(' | '),
          nowText(it.createdAt)
        ]);
      });
    });
    const csv = '\ufeff' + rows.map((r) => r.map((cell) =>
      '"' + String(cell).replace(/"/g, '""') + '"'
    ).join(',')).join('\r\n');
    downloadFile('论文术语表_' + new Date().toISOString().slice(0, 10) + '.csv',
      csv, 'text/csv;charset=utf-8');
    toast('已导出 CSV');
  }

  /* ---------------- 事件 ---------------- */

  function switchTab(name) {
    document.querySelectorAll('.tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.tab === name);
    });
    ['read', 'terms', 'settings'].forEach((v) => {
      $('view-' + v).classList.toggle('active', v === name);
    });
    if (name === 'terms') { updateTermCount(); renderTermsList($('search-input').value); }
  }

  function bindEvents() {
    document.querySelectorAll('.tab').forEach((t) => {
      t.addEventListener('click', () => switchTab(t.dataset.tab));
    });

    $('btn-settings').addEventListener('click', () => {
      const c = cfg();
      $('cfg-key').value = state.settings.apiKey || '';
      $('cfg-base').value = state.settings.baseUrl || c.baseUrl;
      $('cfg-model').value = state.settings.model || c.model;
      $('cfg-clipboard').checked = state.settings.clipboardExplain !== false;
      $('cfg-status').textContent = '';
      switchTab('settings');
    });
    $('btn-back').addEventListener('click', () => switchTab('read'));

    $('btn-save-cfg').addEventListener('click', async () => {
      state.settings = {
        apiKey: $('cfg-key').value.trim(),
        baseUrl: $('cfg-base').value.trim(),
        model: $('cfg-model').value.trim(),
        clipboardExplain: $('cfg-clipboard').checked
      };
      await chrome.storage.local.set({ [STORE.settings]: state.settings });
      $('cfg-status').textContent = '已保存到本机';
      setTimeout(() => { $('cfg-status').textContent = ''; }, 2500);
    });

    $('btn-clear-cache').addEventListener('click', async () => {
      await chrome.storage.local.set({ cache: {} });
      toast('缓存已清空');
    });
    $('btn-clear-terms').addEventListener('click', async () => {
      if (!confirm('确定清空所有术语记录？此操作不可撤销。')) return;
      state.terms = {};
      await chrome.storage.local.set({ [STORE.terms]: {} });
      updateTermCount();
      renderTermsList('');
      toast('术语已清空');
    });

    $('btn-send').addEventListener('click', () => {
      const q = $('question-input').value.trim();
      if (!q) return;
      $('question-input').value = '';
      ask(q);
    });
    $('question-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('btn-send').click();
    });

    $('search-input').addEventListener('input', (e) => renderTermsList(e.target.value));
    $('btn-export-md').addEventListener('click', exportMarkdown);
    $('btn-export-csv').addEventListener('click', exportCsv);

    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === 'selection:pending') applySelection(msg.payload, false);
      if (msg.type === 'selection:result') applySelection(msg.payload, true);
    });
    chrome.storage.session.onChanged.addListener((changes) => {
      if (changes.pageText && changes.pageText.newValue) state.pageText = changes.pageText.newValue;
    });
  }

  async function init() {
    await loadAll();
    bindEvents();
    updateTermCount();
    const data = await chrome.storage.session.get(['lastSelection', 'lastResult']);
    if (data.lastResult) applySelection(data.lastResult, true);
    else if (data.lastSelection) applySelection(data.lastSelection, false);
  }

  init();
})();
