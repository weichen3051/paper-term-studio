// 剪贴板监听（offscreen document）
// 仅用于内置 PDF 等无法注入内容脚本的场景：复制文字即触发解读

const MAX_LEN = 1200;
let lastText = '';
let lastTs = 0;

function looksLikeTerm(text) {
  if (!text) return false;
  if (text.length > MAX_LEN) return false;
  if (!/[\u4e00-\u9fa5a-zA-Z]/.test(text)) return false;
  return true;
}

async function tick() {
  try {
    const text = (await navigator.clipboard.readText()).replace(/\s+/g, ' ').trim();
    const now = Date.now();
    if (text && text !== lastText && looksLikeTerm(text) && now - lastTs > 800) {
      lastText = text;
      lastTs = now;
      chrome.runtime.sendMessage({
        type: 'clipboard:new',
        text: text,
        ts: now
      }).catch(() => {});
    }
  } catch (_) {
    /* 无剪贴板权限或读取被拒 */
  }
}

setInterval(tick, 600);
tick();
