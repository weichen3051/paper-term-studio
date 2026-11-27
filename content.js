// 论文术语解读助手 - 内容脚本
// 职责：捕获正文选区 + 整页正文 + 页内解读气泡

const MAX_TEXT = 400;       // 选中的术语/句子最大长度
const MAX_CONTEXT = 900;    // 选中段落上下文最大长度
const MAX_PAGE = 9000;      // 整页正文最大长度
const BUBBLE_ID = 'term-explain-bubble';

function isEditable(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

// 抓当前页正文：优先 main/article，退化到 body
function getPageText() {
  const nodes = document.querySelectorAll('main, article, [role="main"], .paper, #content, body');
  let text = '';
  for (const el of nodes) {
    const t = (el.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (t.length > text.length) text = t;
    if (text.length > 3000) break;
  }
  return text.slice(0, MAX_PAGE);
}

function savePageText() {
  const pageText = getPageText();
  if (!pageText) return pageText;
  try { chrome.storage.session.set({ pageText: pageText }); } catch (_) {}
  return pageText;
}

function getContextFromSelection(sel) {
  if (!sel || sel.rangeCount === 0) return '';
  let node = sel.anchorNode;
  if (!node) return '';
  let el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  if (!el) return '';

  const blockTags = ['P', 'LI', 'DIV', 'TD', 'SECTION', 'ARTICLE', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'SPAN'];
  let block = el;
  for (let i = 0; i < 6 && block; i++) {
    if (blockTags.includes(block.tagName) && (block.innerText || '').trim().length > 20) break;
    block = block.parentElement;
  }
  if (!block) block = el;
  let text = (block.innerText || block.textContent || '').replace(/\s+/g, ' ').trim();
  if (text.length > MAX_CONTEXT) {
    const chosen = sel.toString().replace(/\s+/g, ' ').trim().slice(0, 60);
    const idx = text.indexOf(chosen);
    if (idx > 0) {
      const start = Math.max(0, idx - 220);
      text = text.slice(start, start + MAX_CONTEXT);
    } else {
      text = text.slice(0, MAX_CONTEXT);
    }
  }
  return text;
}

/* ---------------- 页内气泡 ---------------- */

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function inlineMd(s) {
  return escapeHtml(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code style="background:#f1efe8;padding:0 3px;border-radius:3px">$1</code>');
}

function getBubble() {
  let b = document.getElementById(BUBBLE_ID);
  if (!b) {
    b = document.createElement('div');
    b.id = BUBBLE_ID;
    b.style.cssText = 'position:fixed;z-index:2147483647;width:330px;max-height:60vh;overflow-y:auto;' +
      'background:#fff;color:#2c2c2a;border:1px solid #d8d6cf;border-radius:10px;' +
      'box-shadow:0 6px 24px rgba(0,0,0,.14);font:13px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;' +
      'padding:12px 13px;display:none;box-sizing:border-box;';
    (document.body || document.documentElement).appendChild(b);
  }
  return b;
}

function placeBubble(rect) {
  const b = getBubble();
  const w = 330;
  let left, top;
  if (rect && typeof rect.left === 'number') {
    left = Math.min(window.innerWidth - w - 12, Math.max(12, rect.left));
    top = rect.bottom + 8;
    if (top + 260 > window.innerHeight) top = Math.max(12, (rect.top || 60) - 268);
  } else {
    left = window.innerWidth - w - 16;
    top = 80;
  }
  b.style.left = left + 'px';
  b.style.top = top + 'px';
}

function showBubbleHead(term, loading) {
  const b = getBubble();
  b.innerHTML =
    '<div style="display:flex;align-items:center;gap:6px;margin-bottom:8px">' +
      '<span style="font-weight:600;font-size:14px;flex:1;word-break:break-word">' + escapeHtml(term) + '</span>' +
      '<span data-act="close" style="cursor:pointer;color:#888;font-size:16px;line-height:1">×</span>' +
    '</div>' +
    '<div style="height:1px;background:#e6e4de;margin-bottom:9px"></div>' +
    '<div data-role="body">' + (loading
      ? '<span style="color:#888">正在结合本页面内容解读…</span>'
      : '') + '</div>';
  b.querySelector('[data-act="close"]').addEventListener('click', (e) => {
    e.stopPropagation();
    b.style.display = 'none';
  });
  b.style.display = 'block';
}

function renderBubbleAnswer(answer) {
  const b = getBubble();
  const body = b.querySelector('[data-role="body"]');
  if (!body) return;
  const html = String(answer || '').split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return '';
    if (/^#{1,4}\s+/.test(t)) return '<div style="font-weight:600;margin:8px 0 4px">' + inlineMd(t.replace(/^#{1,4}\s+/, '')) + '</div>';
    if (/^[-*]\s+/.test(t)) return '<div style="margin-left:12px">• ' + inlineMd(t.replace(/^[-*]\s+/, '')) + '</div>';
    return '<div style="margin-bottom:6px">' + inlineMd(t) + '</div>';
  }).join('');
  body.innerHTML = html +
    '<div style="margin-top:10px;padding-top:8px;border-top:1px solid #e6e4de;color:#888;font-size:11px">' +
    '点工具栏「释」图标可在侧栏继续追问 · 再划词可直接切换术语</div>';
  b.scrollTop = 0;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'show:bubble') return;
  showBubbleHead(msg.term || '术语', false);
  placeBubble(msg.rect);
  renderBubbleAnswer(msg.answer);
});

/* ---------------- 划词触发 ---------------- */

function handleSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return;
  const text = sel.toString().replace(/\s+/g, ' ').trim();
  if (!text || text.length > MAX_TEXT) return;
  if (!/[\u4e00-\u9fa5a-zA-Z]/.test(text)) return;
  if (isEditable(document.activeElement)) return;

  const context = getContextFromSelection(sel);
  const pageText = savePageText();
  let rect = null;
  try {
    const r = sel.getRangeAt(0).getBoundingClientRect();
    rect = { left: r.left, top: r.top, bottom: r.bottom, right: r.right, width: r.width, height: r.height };
  } catch (_) {}

  showBubbleHead(text, true);
  placeBubble(rect);

  chrome.runtime.sendMessage({
    type: 'selection:new',
    text: text,
    context: context,
    pageText: pageText,
    rect: rect,
    url: location.href,
    title: document.title
  }).catch(() => {
    const b = getBubble();
    const body = b.querySelector('[data-role="body"]');
    if (body) body.textContent = '消息发送失败，请重新加载扩展。';
  });
}

document.addEventListener('mouseup', (e) => {
  if (e.button !== 0) return;
  setTimeout(handleSelection, 40);
});

document.addEventListener('keyup', (e) => {
  if (['Shift', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
    setTimeout(handleSelection, 80);
  }
});

document.addEventListener('mousedown', (e) => {
  const b = document.getElementById(BUBBLE_ID);
  if (b && b.style.display === 'block' && !b.contains(e.target)) {
    b.style.display = 'none';
  }
});

savePageText();
