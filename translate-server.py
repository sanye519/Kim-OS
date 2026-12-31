"""双引擎本地翻译微服务：Hunyuan-MT-7B 或 Argos Translate，可自由切换。

只监听本机，不调用在线翻译。Python 适配服务本身只依赖标准库；
选择 Argos 时需要另行安装 argostranslate 及 en -> zh 语言包。

GET  /health?engine=hunyuan|argos
POST /translate {"text": "...", "engine": "hunyuan|argos"}
"""
import atexit
import hashlib
import json
import os
import pathlib
import re
import sys
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get('AGY_TRANSLATE_PORT', '7792'))
MODEL_HOST = os.environ.get('AGY_HUNYUAN_URL', 'http://127.0.0.1:7795').rstrip('/')
DATA_DIR = pathlib.Path(__file__).resolve().parent / 'data'
CACHE_FILE = DATA_DIR / 'translation-cache.json'
class _PriorityGate:
    """支持高优先级插队与多槽位并发的翻译闸门（截图/划词翻译优先于后台思考翻译）。"""
    def __init__(self, max_slots=1):
        self._max = max(1, int(max_slots))
        self._active = 0
        self._high_waiters = 0
        self._cond = threading.Condition()

    def acquire(self, high=False):
        with self._cond:
            if high:
                self._high_waiters += 1
            try:
                while self._active >= self._max or (not high and self._high_waiters > 0):
                    self._cond.wait()
                self._active += 1
            finally:
                if high:
                    self._high_waiters -= 1

    def release(self):
        with self._cond:
            self._active = max(0, self._active - 1)
            self._cond.notify_all()


CACHE_LOCK = threading.Lock()
REQUEST_GATES = {
    'hunyuan': _PriorityGate(int(os.environ.get('AGY_HUNYUAN_CONCURRENCY', '2'))),
    'argos': _PriorityGate(1),
}
QUEUE_COUNTS = {'hunyuan': 0, 'argos': 0}
QUEUE_COUNTS_LOCK = threading.Lock()
MAX_QUEUE_PER_ENGINE = int(os.environ.get('AGY_TRANSLATE_MAX_QUEUE', '4'))
MAX_HIGH_PRIORITY_QUEUE = int(os.environ.get('AGY_TRANSLATE_MAX_HIGH_QUEUE', '12'))
CACHE = {}
CACHE_DIRTY = False
CACHE_FLUSH_TIMER = None
CACHE_FLUSH_DELAY_SEC = 3.0
PROMPTS = {
    'zh-CN': 'Translate into natural, fluent Simplified Chinese without explanation. Preserve technical details, Markdown and code; do not summarize or expand.',
    'en': 'Translate into natural, fluent English without explanation. Preserve technical details, Markdown and code; do not summarize or expand.',
    'ja': 'Translate into natural, fluent Japanese without explanation. Preserve technical details, Markdown and code; do not summarize or expand.',
    'ko': 'Translate into natural, fluent Korean without explanation. Preserve technical details, Markdown and code; do not summarize or expand.',
    'fr': 'Translate into natural, fluent French without explanation. Preserve technical details, Markdown and code; do not summarize or expand.',
    'es': 'Translate into natural, fluent Spanish without explanation. Preserve technical details, Markdown and code; do not summarize or expand.',
    'hi': 'Translate into natural, fluent Hindi (Devanagari) without explanation. Preserve technical details, Markdown and code; do not summarize or expand.',
    'id': 'Translate into natural, fluent Indonesian without explanation. Preserve technical details, Markdown and code; do not summarize or expand.',
    'ar': 'Translate into natural, fluent Modern Standard Arabic without explanation. Preserve technical details, Markdown and code; do not summarize or expand.',
}
SUPPORTED_TARGETS = tuple(PROMPTS.keys())
PROMPT = PROMPTS['zh-CN']
PROTECTED = re.compile(r'```[\s\S]*?```|`[^`\n]+`|https?://[^\s<>()]+')


def normalize_engine(value):
    return 'argos' if str(value or '').strip().lower() == 'argos' else 'hunyuan'


def normalize_target_lang(value):
    raw = str(value or 'zh-CN').strip().lower().replace('_', '-')
    if raw in ('zh', 'zh-cn') or raw.startswith('zh-'):
        return 'zh-CN'
    if raw in ('in',) or raw.startswith('in-'):
        return 'id'
    if raw in SUPPORTED_TARGETS:
        return raw
    base = raw.split('-')[0]
    if base in SUPPORTED_TARGETS:
        return base
    return 'zh-CN'


def load_cache():
    global CACHE
    try:
        value = json.loads(CACHE_FILE.read_text(encoding='utf-8'))
        if isinstance(value, dict) and isinstance(value.get('items'), dict):
            CACHE = {
                k: v for k, v in value['items'].items()
                if isinstance(v, dict) and isinstance(v.get('translated'), str)
            }
    except Exception:
        CACHE = {}
CACHE_DIRTY = False
CACHE_FLUSH_TIMER = None
CACHE_FLUSH_DELAY_SEC = 3.0


def cache_key(text, engine, target_lang='zh-CN'):
    target = normalize_target_lang(target_lang)
    if engine == 'argos':
        prefix = 'argos-en-zh-v1:'
    elif target == 'zh-CN':
        prefix = 'hunyuan-mt-7b-v5:'
    else:
        prefix = f'hunyuan-mt-7b-v5:{target}:'
    return prefix + hashlib.sha256(text.encode('utf-8')).hexdigest()


def cache_get(text, engine, target_lang='zh-CN'):
    key = cache_key(text, engine, target_lang)
    with CACHE_LOCK:
        item = CACHE.get(key)
        if item:
            CACHE.pop(key)
            CACHE[key] = item
        return item


def _flush_cache_to_disk():
    global CACHE_DIRTY, CACHE_FLUSH_TIMER
    with CACHE_LOCK:
        CACHE_FLUSH_TIMER = None
        if not CACHE_DIRTY:
            return
        snapshot = dict(CACHE)
        CACHE_DIRTY = False
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        temp = CACHE_FILE.with_suffix('.tmp')
        temp.write_text(
            json.dumps({'version': 3, 'engines': ['hunyuan', 'argos'], 'items': snapshot}, ensure_ascii=False),
            encoding='utf-8',
        )
        os.replace(temp, CACHE_FILE)
    except Exception:
        with CACHE_LOCK:
            CACHE_DIRTY = True


def _schedule_cache_flush():
    global CACHE_FLUSH_TIMER
    if CACHE_FLUSH_TIMER is not None:
        return
    timer = threading.Timer(CACHE_FLUSH_DELAY_SEC, _flush_cache_to_disk)
    timer.daemon = True
    CACHE_FLUSH_TIMER = timer
    timer.start()


atexit.register(_flush_cache_to_disk)


def cache_put(text, translated, engine, target_lang='zh-CN'):
    global CACHE_DIRTY
    key = cache_key(text, engine, target_lang)
    with CACHE_LOCK:
        CACHE[key] = {'translated': translated, 'createdAt': int(time.time() * 1000)}
        if len(CACHE) > 12000:
            for old_key in list(CACHE)[:len(CACHE) - 10000]:
                CACHE.pop(old_key, None)
        CACHE_DIRTY = True
        _schedule_cache_flush()


def is_translatable(text, target_lang='zh-CN'):
    target = normalize_target_lang(target_lang)
    clean = PROTECTED.sub('', text)
    latin_words = re.findall(r'[A-Za-z]{2,}', clean)
    latin_chars = re.findall(r'[A-Za-z]', clean)
    han_chars = re.findall(r'[\u4e00-\u9fff]', clean)
    kana_chars = re.findall(r'[\u3040-\u309f\u30a0-\u30ff]', clean)
    if target == 'zh-CN':
        return (len(latin_words) >= 2 and len(latin_chars) >= 12) or len(kana_chars) >= 3
    if target == 'ja':
        # Already predominantly Japanese if kana is present with minimal English
        if len(kana_chars) >= 4 and len(latin_words) <= 2:
            return False
        if len(kana_chars) >= 8 and (len(kana_chars) + len(han_chars)) >= len(latin_chars) * 1.2 and len(latin_words) <= 4:
            return False
        return (len(han_chars) >= 2 and len(kana_chars) < 3) or (len(latin_words) >= 2 and len(latin_chars) >= 10)
    if target == 'en':
        return (len(han_chars) + len(kana_chars)) >= 2
    if target == 'ko':
        hangul = len(re.findall(r'[\uac00-\ud7af\u1100-\u11ff]', clean))
        return hangul < 4 and ((len(han_chars) + len(kana_chars)) >= 2 or (len(latin_words) >= 2 and len(latin_chars) >= 10))
    if target == 'ar':
        arabic = len(re.findall(r'[\u0600-\u06ff]', clean))
        return arabic < 4 and ((len(han_chars) + len(kana_chars)) >= 2 or (len(latin_words) >= 2 and len(latin_chars) >= 10))
    if target == 'hi':
        devanagari = len(re.findall(r'[\u0900-\u097f]', clean))
        return devanagari < 4 and ((len(han_chars) + len(kana_chars)) >= 2 or (len(latin_words) >= 2 and len(latin_chars) >= 10))
    if target in ('fr', 'es', 'id'):
        non_latin = len(re.findall(r'[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u0600-\u06ff\u0900-\u097f]', clean))
        return non_latin >= 2 or (len(latin_words) >= 3 and len(latin_chars) >= 16)
    return len(latin_words) >= 2 and len(latin_chars) >= 12


def validate_translation(source, translated, target_lang='zh-CN'):
    """Reject obvious refusals, prompt leakage, and untranslated failures."""
    target = normalize_target_lang(target_lang)
    if not translated or len(translated) > max(12000, len(source) * 12):
        return False
    if not is_translatable(source, target):
        return True
    clean_source = PROTECTED.sub('', source)
    clean_translation = PROTECTED.sub('', translated)
    if re.search(
        r'作为(?:一个|一款)?(?:AI|人工智能)|以下是(?:翻译|原文)|Translation:|Here is the translation|As an AI|以下が翻訳|翻訳は以下の通り',
        translated,
        re.I,
    ):
        return False
    leaked_markers = (
        '请保留所有的 Markdown',
        '仅应包含中文翻译',
        '切勿机械地逐字翻译',
        '不要对原文内容进行总结',
        'Preserve technical details, Markdown and code',
    )
    if any(marker in translated for marker in leaked_markers):
        return False
    if target == 'zh-CN':
        cjk = len(re.findall(r'[\u4e00-\u9fff]', clean_translation))
        english_words = len(re.findall(r'\b[A-Za-z]{3,}\b', clean_translation))
        source_words = len(re.findall(r'\b[A-Za-z]{2,}\b', clean_source))
        if cjk < 2 or (source_words >= 8 and english_words > source_words * 1.35 and cjk < 12):
            return False
        return True
    if target == 'ja':
        kana = len(re.findall(r'[\u3040-\u309f\u30a0-\u30ff]', clean_translation))
        han = len(re.findall(r'[\u4e00-\u9fff]', clean_translation))
        if kana >= 1:
            return True
        if han >= 2 and len(clean_source.strip()) < 12:
            return True
        return False
    if target == 'en':
        en_words = len(re.findall(r'\b[A-Za-z]{2,}\b', clean_translation))
        cjk_in = len(re.findall(r'[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff]', clean_source))
        cjk_out = len(re.findall(r'[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff]', clean_translation))
        if en_words < 1:
            return False
        if cjk_in >= 6 and cjk_out >= max(4, int(cjk_in * 0.6)):
            return False
        return True
    if target == 'ko':
        return bool(re.search(r'[\uac00-\ud7af\u1100-\u11ff]', clean_translation)) or len(clean_source.strip()) < 12
    if target == 'ar':
        return bool(re.search(r'[\u0600-\u06ff]', clean_translation)) or len(clean_source.strip()) < 12
    if target == 'hi':
        return bool(re.search(r'[\u0900-\u097f]', clean_translation)) or len(clean_source.strip()) < 12
    if target in ('fr', 'es', 'id'):
        if len(clean_translation.strip()) < 2:
            return False
        cjk_out = len(re.findall(r'[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff]', clean_translation))
        if cjk_out >= 4:
            return False
        src_words = re.findall(r'\b[A-Za-z]{2,}\b', clean_source)
        if len(src_words) >= 4 and clean_translation.strip().lower() == clean_source.strip().lower():
            return False
        return True
    return True


def translate_with_hunyuan(text, target_lang='zh-CN'):
    target = normalize_target_lang(target_lang)
    prompt = PROMPTS.get(target, PROMPT)
    # The GGUF chat template is most reliable with one user message. A separate
    # system prompt can be continued into the translated answer.
    payload = {
        'messages': [
            {'role': 'user', 'content': prompt + '\n\n' + text},
        ],
        'temperature': 0.1,
        'top_p': 0.6,
        'top_k': 20,
        'repetition_penalty': 1.05,
        'max_tokens': min(8192, max(256, len(text) * 3)),
        'stream': False,
        'add_generation_prompt': False,
        'cache_prompt': True,
    }
    req = urllib.request.Request(
        MODEL_HOST + '/v1/chat/completions',
        data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
        headers={'Content-Type': 'application/json; charset=utf-8'},
    )
    with urllib.request.urlopen(req, timeout=240) as response:
        data = json.load(response)
    choices = data.get('choices') or []
    if not choices:
        raise RuntimeError('翻译模型没有返回内容')
    translated = str(choices[0].get('message', {}).get('content', '')).strip()
    if not validate_translation(text, translated, target):
        raise RuntimeError('译文质量校验未通过，保留原文')
    return translated


# ── Argos Translate：保留原来的轻量离线模型和代码保护逻辑 ──
_ARGOS_TRANSLATOR = None
_ARGOS_LOCK = threading.Lock()
_FENCE_RE = re.compile(r'(```[\s\S]*?```)')
_LIST_PREFIX_RE = re.compile(r'^(\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s+)+)')
_PROTECT_RE = re.compile(
    r'`[^`\n]+`'
    r'|https?://[^\s<>()]+'
    r'|(?:[A-Za-z]:)?(?:[\\/][A-Za-z0-9._-]+)+/?'
    r'|\b[A-Za-z0-9._-]+/[A-Za-z0-9._/-]+\b'
    r'|\b[A-Za-z0-9_-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|css|html|json|md|ps1|sh|yml|yaml|txt|log)\b'
    r'|[\u4e00-\u9fff]+(?:[\u3000-\u303f\uff00-\uffef\s]*[\u4e00-\u9fff]+)*'
)


def _split_offline_sentences(text, max_chars=420):
    """纯离线分句，避免 stanza 联网及 CTranslate2 超长截断。"""
    out = []
    for raw in re.split(r'(?<=[.!?。！？])\s+|\n+', text or ''):
        seg = raw.strip()
        if not seg:
            continue
        while len(seg) > max_chars:
            cut = seg.rfind(' ', 80, max_chars)
            if cut <= 0:
                cut = max_chars
            out.append(seg[:cut].strip())
            seg = seg[cut:].strip()
        if seg:
            out.append(seg)
    return out or ([text] if text else [])


class _RegexSentencizer:
    def split_sentences(self, text):
        return _split_offline_sentences(text)


def _load_argos():
    global _ARGOS_TRANSLATOR
    if _ARGOS_TRANSLATOR is not None:
        return _ARGOS_TRANSLATOR
    with _ARGOS_LOCK:
        if _ARGOS_TRANSLATOR is not None:
            return _ARGOS_TRANSLATOR
        import argostranslate.translate as tr

        langs = tr.get_installed_languages()
        en = next((lang for lang in langs if lang.code == 'en'), None)
        zh = next((lang for lang in langs if lang.code == 'zh'), None)
        if not en or not zh:
            raise RuntimeError('缺少 en 或 zh 语言包，请先安装 Argos Translate 的 en -> zh')
        translator = en.get_translation(zh)
        if translator is None:
            raise RuntimeError('Argos Translate 的 en -> zh 翻译包未安装')
        for obj in (translator, getattr(translator, 'underlying', None)):
            if obj is not None and hasattr(obj, 'sentencizer'):
                obj.sentencizer = _RegexSentencizer()
        _ARGOS_TRANSLATOR = translator
        return translator


def _pick_ph_prefix(text):
    for candidate in ('PH', 'VP', 'ZQ', 'KX'):
        if candidate not in text:
            return candidate
    return 'XPH'


def _protect_spans(text):
    prefix = _pick_ph_prefix(text)
    saved = []

    def _repl(match):
        idx = len(saved)
        saved.append(match.group(0))
        return f'{prefix}{idx}X'

    protected = _PROTECT_RE.sub(_repl, text)
    protected = protected.replace('->', ' → ').replace('=>', ' ⇒ ')
    return protected, saved, prefix


def _restore_spans(text, saved, prefix):
    if not saved:
        return text
    pattern = re.compile(re.escape(prefix) + r'(\d+)X', re.IGNORECASE)

    def _repl(match):
        idx = int(match.group(1))
        return saved[idx] if 0 <= idx < len(saved) else match.group(0)

    return pattern.sub(_repl, text)


def _should_skip_line(original_line, protected_body, prefix):
    stripped = re.sub(re.escape(prefix) + r'\d+X', ' ', protected_body)
    words = re.findall(r'[A-Za-z]{2,}', stripped)
    if not words:
        return True
    non_code = re.sub(r'`[^`\n]+`|https?://\S+', ' ', original_line)
    cjk = len(re.findall(r'[\u4e00-\u9fff]', non_code))
    if cjk >= 12 and len(words) <= 2:
        return True
    if cjk >= 6 and len(words) <= 1:
        return True
    return False


def _translate_argos_line(line):
    if not line.strip():
        return line
    match = _LIST_PREFIX_RE.match(line)
    prefix_md = match.group(1) if match else ''
    body = line[len(prefix_md):] if match else line
    if not body.strip():
        return line
    protected, saved, ph_prefix = _protect_spans(body)
    if _should_skip_line(body, protected, ph_prefix):
        return line
    with _ARGOS_LOCK:
        translated = (_ARGOS_TRANSLATOR.translate(protected) or '').strip()
    if not translated:
        return line
    return f'{prefix_md}{_restore_spans(translated, saved, ph_prefix)}'


def _translate_argos_prose(text):
    out = []
    for line in text.splitlines():
        out.append('' if not line.strip() else _translate_argos_line(line))
    result = '\n'.join(out)
    if text.endswith('\n') and not result.endswith('\n'):
        result += '\n'
    return result


def translate_with_argos(text):
    _load_argos()
    text = (text or '').strip('\r\n')
    if not text.strip():
        return ''
    parts = _FENCE_RE.split(text)
    out = []
    for part in parts:
        if not part:
            continue
        if part.startswith('```') and part.endswith('```') and len(part) >= 6:
            if out and not out[-1].endswith('\n'):
                out.append('\n')
            out.append(part)
        else:
            out.append(_translate_argos_prose(part))
    return ''.join(out).strip()


def translate_text(text, engine, target_lang='zh-CN'):
    target = normalize_target_lang(target_lang)
    if engine == 'argos':
        if target != 'zh-CN':
            raise RuntimeError('Argos 离线引擎仅支持译为中文，请切换为混元 HY')
        return translate_with_argos(text)
    if not is_translatable(text, target):
        return text
    return translate_with_hunyuan(text, target)


def engine_health(engine):
    if engine == 'argos':
        try:
            _load_argos()
            return True, 'Argos en-zh', ''
        except Exception as exc:
            return False, 'Argos en-zh', str(exc)[:240]
    try:
        with urllib.request.urlopen(MODEL_HOST + '/health', timeout=1) as response:
            healthy = response.status == 200
        return healthy, 'Hunyuan-MT-7B', '' if healthy else '混元模型尚未就绪'
    except Exception as exc:
        return False, 'Hunyuan-MT-7B', str(exc)[:240]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def send_json(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode('utf-8')
        try:
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (ConnectionAbortedError, BrokenPipeError, ConnectionResetError, OSError):
            pass

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != '/health':
            self.send_json(404, {'ok': False, 'error': 'Not found'})
            return
        requested = urllib.parse.parse_qs(parsed.query).get('engine', [''])[0]
        if not requested:
            self.send_json(200, {'ok': True, 'engines': ['hunyuan', 'argos'], 'cachedItems': len(CACHE)})
            return
        engine = normalize_engine(requested)
        healthy, model, error = engine_health(engine)
        self.send_json(200, {
            'ok': healthy,
            'engine': engine,
            'model': model,
            'cachedItems': len(CACHE),
            **({'error': error} if error else {}),
        })

    def do_POST(self):
        try:
            if urllib.parse.urlsplit(self.path).path != '/translate':
                self.send_json(404, {'ok': False, 'error': 'Not found'})
                return
            length = int(self.headers.get('Content-Length', '0'))
            body = json.loads(self.rfile.read(min(length, 2_000_000)) or b'{}')
            text = str(body.get('text', ''))
            engine = normalize_engine(body.get('engine'))
            target_lang = normalize_target_lang(body.get('to') or body.get('targetLang') or 'zh-CN')
            high_priority = str(body.get('priority', '')).strip().lower() == 'high'
            if not text:
                self.send_json(200, {'ok': True, 'translated': '', 'engine': engine, 'targetLang': target_lang})
                return
            if len(text) > 24000:
                self.send_json(400, {'ok': False, 'error': '翻译内容过长'})
                return
            cached = cache_get(text, engine, target_lang)
            if cached:
                self.send_json(200, {'ok': True, 'translated': cached['translated'], 'engine': engine, 'targetLang': target_lang, 'cached': True})
                return
            queue_limit = MAX_HIGH_PRIORITY_QUEUE if high_priority else MAX_QUEUE_PER_ENGINE
            with QUEUE_COUNTS_LOCK:
                if QUEUE_COUNTS[engine] >= queue_limit:
                    self.send_json(429, {'ok': False, 'error': '翻译队列已满，请稍后再试'})
                    return
                QUEUE_COUNTS[engine] += 1
            try:
                gate = REQUEST_GATES[engine]
                gate.acquire(high=high_priority)
                try:
                    cached = cache_get(text, engine, target_lang)
                    if cached:
                        self.send_json(200, {'ok': True, 'translated': cached['translated'], 'engine': engine, 'targetLang': target_lang, 'cached': True})
                        return
                    translated = translate_text(text, engine, target_lang)
                finally:
                    gate.release()
            finally:
                with QUEUE_COUNTS_LOCK:
                    QUEUE_COUNTS[engine] = max(0, QUEUE_COUNTS[engine] - 1)
            cache_put(text, translated, engine, target_lang)
            self.send_json(200, {'ok': True, 'translated': translated, 'engine': engine, 'targetLang': target_lang, 'cached': False})
        except (ConnectionAbortedError, BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            self.send_json(502, {'ok': False, 'error': str(exc)[:240]})


if __name__ == '__main__':
    load_cache()
    print('Local translation service (Hunyuan HY / Argos) ready on 127.0.0.1:%d' % PORT, flush=True)
    try:
        ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
    except KeyboardInterrupt:
        _flush_cache_to_disk()
        sys.exit(0)
    finally:
        _flush_cache_to_disk()
