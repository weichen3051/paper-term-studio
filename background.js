// 论文术语解读助手 - Service Worker
// 职责：AI 请求集中处理、页面内容上下文、划词消息分发、侧栏与页内气泡联动

importScripts('config.js');

const PANEL_STATE_KEY = 'lastSelection';
const LAST_RESULT_KEY = 'lastResult';
const PAGE_TEXT_KEY = 'pageText';
const SETTINGS_KEY = 'settings';
const CACHE_KEY = 'cache';
const MAX_CONTEXT = 900;

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'explain-selection',
    title: '解读选中术语',
    contexts: ['selection']
  });
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.warn('setPanelBehavior failed:', err));
  ensureOffscreen().catch((err) => console.warn('offscreen init failed:', err));
});

/* ---------------- 剪贴板监听（内置 PDF 用） ---------------- */

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  if (existing.length > 0) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['CLIPBOARD'],
    justification: '监听复制操作，为内置 PDF 阅读器提供术语解读'
  });
}

ensureOffscreen().catch((err) => console.warn('offscreen init failed:', err));

chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
});

/* ---------------- 配置 ---------------- */

async function getConfig() {
  const base = (typeof DEEPSEEK_CONFIG !== 'undefined') ? DEEPSEEK_CONFIG : {};
  const d = await chrome.storage.local.get(SETTINGS_KEY);
  const saved = d[SETTINGS_KEY] || {};
  const clean = {};
  Object.keys(saved).forEach((k) => { if (saved[k]) clean[k] = saved[k]; });
  return {
    apiKey: clean.apiKey || base.apiKey || '',
    baseUrl: clean.baseUrl || base.baseUrl || 'https://api.deepseek.com',
    model: clean.model || base.model || 'deepseek-chat',
    temperature: (typeof base.temperature === 'number') ? base.temperature : 0.3
  };
}

/* ---------------- "什么是XX" 解析 ---------------- */

function cleanTerm(s) {
  return String(s || '')
    .replace(/^[\s"'“”‘’「」『』《》〈〉`*_]+|[\s"'“”‘’「」『』《》〈〉`*_？?！!。，,、；;：:]+$/g, '')
    .trim();
}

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
    if (m && m[1] && m[1].trim()) return cleanTerm(m[1]);
  }
  return null;
}

/* ---------------- 提示词与请求 ---------------- */

function systemPrompt() {
  return '你是一位资深的学术论文阅读助手。用户正在读论文并询问一个专业术语。\n' +
    '请结合用户当前阅读的页面内容，解释这个术语，并说明它在这篇论文语境中的具体含义，而不是泛泛的词典定义。\n' +
    '要求：\n' +
    '1. 先给一句准确的定义，再讲它在文中的具体作用和所指。\n' +
    '2. 优先引用页面正文中提到该术语的句子来佐证你的解释。\n' +
    '3. 不要套用固定栏目或模板，自由组织语言，像一位导师当面讲解。\n' +
    '4. 重点突出，篇幅控制在 200~350 字；必要时可分段、用列表。\n' +
    '5. 关键术语可用 **加粗**，公式或专有记号用反引号包裹。\n' +
    '6. 不要复述用户的问题，不要写"根据上下文"这类废话开头。';
}

function buildMessages(opts) {
  const term = opts.term;
  const pageText = opts.pageText || '';
  const context = opts.context || '';
  const parts = [];

  if (opts.passageMode) {
    parts.push('用户在论文里复制了下面这段内容，请解释这段话讲的是什么，并重点讲清楚其中的专业术语：');
    parts.push('\n' + context);
    if (pageText) parts.push('\n当前页面正文（节选，供判断语境）：\n' + pageText);
    return [
      { role: 'system', content: systemPrompt() },
      { role: 'user', content: parts.join('\n') }
    ];
  }

  if (opts.history && opts.history.length) {
    parts.push('用户正在读一篇论文，之前已经解释过术语：' + term);
    if (context) parts.push('\n用户选中的原文片段：\n' + context);
    if (pageText) parts.push('\n当前页面正文（节选）：\n' + pageText);
    parts.push('\n此前对话：');
    opts.history.forEach((h) => {
      parts.push('用户：' + h.q + '\n助手：' + h.a);
    });
    parts.push('\n用户现在追问：' + opts.question);
  } else {
    parts.push('请解释术语：' + term);
    if (context) parts.push('\n用户选中的原文片段：\n' + context);
    if (pageText) {
      parts.push('\n用户当前正在阅读的页面正文（请结合其中相关内容，说明这个术语在这篇论文里的具体含义；' +
        '如果正文中没有直接提到，就给出该领域的通用解释）：\n' + pageText);
    }
  }

  return [
    { role: 'system', content: systemPrompt() },
    { role: 'user', content: parts.join('\n') }
  ];
}

async function callDeepSeek(messages) {
  const c = await getConfig();
  if (!c.apiKey) throw new Error('还没有配置 API Key，请在面板右上角「设置」里填写，或编辑 config.js');
  const resp = await fetch(c.baseUrl.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + c.apiKey
    },
    body: JSON.stringify({
      model: c.model,
      messages: messages,
      temperature: c.temperature,
      stream: false
    })
  });
  if (!resp.ok) {
    let detail = '';
    try { detail = (await resp.json()).error?.message || ''; } catch (_) {}
    throw new Error('接口返回 ' + resp.status + (detail ? '：' + detail : ''));
  }
  const data = await resp.json();
  const text = data.choices && data.choices[0] && data.choices[0].message &&
    data.choices[0].message.content;
  if (!text) throw new Error('接口没有返回内容');
  return text.trim();
}

function hashString(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return 'h' + (h >>> 0).toString(36);
}

async function answerFor(opts) {
  const key = hashString((opts.term || '').toLowerCase() + '|' + (opts.pageText || '').slice(0, 2000) + '|' +
    (opts.context || '').slice(0, 300) + '|' + (opts.passageMode ? 'p' : 't'));
  const d = await chrome.storage.local.get(CACHE_KEY);
  const cache = d[CACHE_KEY] || {};
  if (!opts.history && !opts.passageMode && cache[key] && cache[key].answer) return cache[key].answer;
  const answer = await callDeepSeek(buildMessages(opts));
  if (!opts.history && !opts.passageMode) {
    cache[key] = { answer: answer, ts: Date.now() };
    await chrome.storage.local.set({ [CACHE_KEY]: cache });
  }
  return answer;
}

function notifyPanel(type, payload) {
  return chrome.runtime.sendMessage({ type: type, payload: payload }).catch(() => {});
}

/* ---------------- 划词 ---------------- */

async function handleSelection(msg, tab) {
  const text = String(msg.text || '').trim();
  if (!text) return;

  const session = await chrome.storage.session.get(PAGE_TEXT_KEY);
  const pageText = String(msg.pageText || session[PAGE_TEXT_KEY] || '').slice(0, 9000);
  const context = String(msg.context || '').slice(0, 900);
  const title = msg.title || (tab && tab.title) || '';
  const url = msg.url || (tab && tab.url) || '';

  const parsed = parseTermQuestion(text);
  const term = parsed || text;

  const payload = {
    text: text,
    term: term,
    context: context,
    pageText: pageText,
    title: title,
    url: url,
    rect: msg.rect || null,
    source: 'selection',
    ts: Date.now()
  };

  await chrome.storage.session.set({ [PANEL_STATE_KEY]: payload });
  await notifyPanel('selection:pending', payload);

  let answer;
  try {
    answer = await answerFor({ term: term, context: context, pageText: pageText });
  } catch (err) {
    answer = '解读失败：' + (err.message || '未知错误');
  }

  const result = Object.assign({}, payload, { answer: answer });
  await chrome.storage.session.set({ [LAST_RESULT_KEY]: result });
  await notifyPanel('selection:result', result);

  if (tab && tab.id != null) {
    chrome.tabs.sendMessage(tab.id, {
      type: 'show:bubble',
      term: term,
      answer: answer,
      rect: payload.rect
    }).catch(() => {});
  }
}

/* ---------------- 消息入口 ---------------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  if (msg.type === 'selection:new') {
    handleSelection(msg, sender.tab).catch((err) => {
      console.warn('handleSelection failed:', err);
    });
    return false;
  }

  if (msg.type === 'clipboard:new') {
    // 复制即解读：用于内置 PDF 等无法通过划词捕获的场景
    (async () => {
      try {
        const text = String(msg.text || '').trim();
        if (!text) return;
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const tab = tabs[0];
        // 普通网页划词已经会触发，避免重复解读
        const isPdf = tab && /\.pdf($|\?)/i.test(tab.url || '');
        if (!isPdf) return;
        const settings = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
        if (settings.clipboardExplain === false) return;

        const parsed = parseTermQuestion(text);
        const passageMode = !parsed && text.length > 80;
        const term = parsed || (passageMode ? '这段内容' : text);
        const context = text.length > MAX_CONTEXT ? text.slice(0, MAX_CONTEXT) : text;
        const payload = {
          text: text,
          term: term,
          context: passageMode ? context : (parsed ? '' : context),
          pageText: '',
          title: tab.title || '',
          url: tab.url || '',
          rect: null,
          source: 'clipboard',
          ts: Date.now()
        };
        await chrome.storage.session.set({ [PANEL_STATE_KEY]: payload });
        await notifyPanel('selection:pending', payload);
        await chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});

        let answer;
        try {
          answer = await answerFor({
            term: term,
            context: payload.context,
            pageText: '',
            passageMode: passageMode
          });
        } catch (err) {
          answer = '解读失败：' + (err.message || '未知错误');
        }
        const result = Object.assign({}, payload, { answer: answer });
        await chrome.storage.session.set({ [LAST_RESULT_KEY]: result });
        await notifyPanel('selection:result', result);
      } catch (err) {
        console.warn('clipboard flow failed:', err);
      }
    })();
    return false;
  }

  if (msg.type === 'ask:auto') {
    (async () => {
      try {
        const question = String(msg.question || '').trim();
        const session = await chrome.storage.session.get([PANEL_STATE_KEY, PAGE_TEXT_KEY]);
        const last = session[PANEL_STATE_KEY] || {};
        const pageText = String(msg.pageText || session[PAGE_TEXT_KEY] || '').slice(0, 9000);
        const parsed = parseTermQuestion(question);

        let mode, term, answer;
        if (parsed) {
          mode = 'term';
          term = parsed;
          answer = await answerFor({
            term: term,
            context: '',
            pageText: pageText || last.pageText || ''
          });
        } else if (msg.term && msg.hasAnswer) {
          mode = 'followup';
          term = msg.term;
          answer = await answerFor({
            term: term,
            context: msg.context || last.context || '',
            pageText: pageText || last.pageText || '',
            history: msg.history || [],
            question: question
          });
        } else {
          mode = 'term';
          term = cleanTerm(question);
          answer = await answerFor({ term: term, context: '', pageText: pageText });
        }
        sendResponse({ ok: true, mode: mode, term: term, answer: answer });
      } catch (err) {
        sendResponse({ ok: false, error: err.message || '请求失败' });
      }
    })();
    return true;
  }

  return false;
});

/* ---------------- 右键菜单 ---------------- */

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'explain-selection') return;
  const text = (info.selectionText || '').trim();
  if (!text) return;
  handleSelection({ text: text, context: '', url: tab && tab.url, title: tab && tab.title }, tab)
    .catch((err) => console.warn(err));
  if (tab) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
});
