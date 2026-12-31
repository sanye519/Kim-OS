const BROWSER_SERVER_RE = /chrome-devtools/i;
const BROWSER_TOOL_STRICT_RE = /(?:chrome-devtools|playwright|puppeteer|\bbrowser_[a-z_]+|open_browser_url|navigate_page|new_page|select_page|close_page|list_pages|take_screenshot|take_snapshot|fill_form|type_text|press_key|evaluate_script|wait_for|list_console_messages|get_console_message|list_network_requests|get_network_request|get_css_styles|lighthouse_audit|emulate|resize_page|screencast_start|screencast_stop|handle_dialog|upload_file)/i;
const BROWSER_TOOL_SOFT_RE = /\b(?:click|hover|drag|fill|navigate|screenshot|snapshot)\b/i;

function parseBrowserToolInput(raw) {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' ? raw : {};
}

export function browserToolCallOf(ev) {
  const inp = parseBrowserToolInput(ev?.rawInput);
  if (BROWSER_SERVER_RE.test(String(inp.server || '')) && typeof inp.tool === 'string' && inp.tool.trim()) {
    const args = inp.arguments && typeof inp.arguments === 'object'
      ? inp.arguments
      : (inp.args && typeof inp.args === 'object' ? inp.args : {});
    return { name: inp.tool.trim(), args };
  }
  return { name: String(ev?.title || ''), args: inp };
}

export function isBrowserToolEvent(ev) {
  if (!ev) return false;
  const kind = String(ev.kind || '').toLowerCase();
  if (kind === 'execute' || kind === 'bash') return false;
  const inp = parseBrowserToolInput(ev.rawInput);
  if (BROWSER_SERVER_RE.test(String(inp.server || '')) && typeof inp.tool === 'string' && inp.tool.trim()) {
    return true;
  }
  const title = String(ev.title || '');
  if (BROWSER_TOOL_STRICT_RE.test(title)) return true;
  if (kind === 'fetch' && /http/i.test(title)) return true;
  if (BROWSER_TOOL_SOFT_RE.test(title)) {
    if ('pageId' in inp || 'uid' in inp || 'from_uid' in inp || 'url' in inp || 'selector' in inp) return true;
    if (typeof ev.rawInput === 'string' && /"pageId"|"uid"|"selector"|"url"\s*:/.test(ev.rawInput)) return true;
  }
  return false;
}
