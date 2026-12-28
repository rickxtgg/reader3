const mainEl = document.getElementById('main');
const BOOK_ID = mainEl.dataset.bookId;
const BOOK_DIR = mainEl.dataset.bookDir || '';
window.BOOK_ID = BOOK_ID;
window.BOOK_DIR = BOOK_DIR;
const CHAPTER_INDEX = parseInt(mainEl.dataset.chapterIndex, 10);
const TOTAL_CHAPTERS = parseInt(mainEl.dataset.totalChapters, 10);
const CURRENT_HREF = mainEl.dataset.currentHref;
const spineHrefs = JSON.parse(mainEl.dataset.spineHrefs);
window.__deferredImageRewrite = BOOK_ID;
window.TTS_PARAGRAPH_SELECTORS = window.TTS_PARAGRAPH_SELECTORS || 'p, div, h1, h2, h3, h4, h5, h6, li, blockquote, td, th';
const urlParams = new URLSearchParams(window.location.search);
const IS_AUTOPLAY_JUMP = urlParams.get('autoplay') === '1';
const CONTINUE_LISTENING = urlParams.get('listen') === '1';
const RESUME_PARAM = CONTINUE_LISTENING ? null : urlParams.get('para');
const SKIP_RESUME_PROMPT = IS_AUTOPLAY_JUMP || CONTINUE_LISTENING || urlParams.get('resume') === '1';
const SERVER_TTS_CONFIG = JSON.parse(mainEl.dataset.ttsConfig || '{}');
const SERVER_PRELOAD_DEFAULT = SERVER_TTS_CONFIG?.preload_count ?? -1;
const SERVER_SAVED_REFS = SERVER_TTS_CONFIG?.saved_refs ?? [];

window.Reader = window.Reader || {};
Reader.bookId = BOOK_ID;
Reader.chapterIndex = CHAPTER_INDEX;
Reader.totalChapters = TOTAL_CHAPTERS;
Reader.currentHref = CURRENT_HREF;
const restorePosition = RESUME_PARAM === null && !IS_AUTOPLAY_JUMP && !CONTINUE_LISTENING &&
    !location.hash && !urlParams.has('locate') && urlParams.get('from_start') !== '1';
Reader.storageKey = window.ReadingPosition?.watch(mainEl, restorePosition);
Reader.serverTtsConfig = SERVER_TTS_CONFIG;

function bookReadUrl(chapterIndex, extraParams) {
    const params = new URLSearchParams();
    if (extraParams) {
        for (const [key, value] of Object.entries(extraParams)) {
            if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
        }
    }
    if (BOOK_DIR) params.set('dir', BOOK_DIR);
    const qs = params.toString();
    return '/read/' + encodeURIComponent(BOOK_ID) + '/' + chapterIndex + (qs ? '?' + qs : '');
}

function progressQuery() {
    const params = new URLSearchParams();
    params.set('book_id', BOOK_ID);
    if (BOOK_DIR) params.set('directory', BOOK_DIR);
    if (mainEl.dataset.progressKey) params.set('progress_key', mainEl.dataset.progressKey);
    return params.toString();
}

function showMessage(type, text) {
    if (document.getElementById('voice-dialog').open) {
        document.getElementById('settings-status').textContent = text;
        return;
    }
    const container = document.getElementById('message-container');
    if (!container) {
        console.log(type, text);
        return;
    }
    const el = document.createElement('div');
    el.className = 'message-item ' + (type || 'info');
    el.textContent = text;
    container.appendChild(el);
    requestAnimationFrame(() => {
        el.style.opacity = '1';
        el.style.transform = 'translateY(0)';
    });
    setTimeout(() => {
        el.style.opacity = '0';
        el.style.transform = 'translateY(-4px)';
    }, 3500);
    setTimeout(() => {
        if (el.parentNode === container) {
            container.removeChild(el);
        }
    }, 4000);
}

const THEME_KEY = 'reader3_theme';
const FONT_KEY = 'reader3_font';
const FONT_MAP = {
    // 宋体类（衬线体）
    'serif': '"Georgia"',
    'songti': '"SimSun"',
    'nsongti': '"NSimSun"',
    'songti_sc': '"Songti SC"',
    'songti_tc': '"Songti TC"',
    'mingliu': '"MingLiU"',
    'pmingliu': '"PMingLiU"',
    'notoserif': '"Noto Serif SC"',
    'notoseriftc': '"Noto Serif TC"',
    'trad': '"Noto Serif TC"', // 繁体书面
    // 黑体类（无衬线体）
    'heiti': '"SimHei"',
    'yahei': '"Microsoft YaHei"',
    'notosanssc': '"Noto Sans SC"',
    'notosanstc': '"Noto Sans TC"',
    // 手写/书法字体
    'kuaile': '"ZCOOL KuaiLe"',
    'mashan': '"Ma Shan Zheng"',
    'caoshu': '"Liu Jian Mao Cao"',
    'lishu': '"LiSu"',
    'xingkai': '"Zhi Mang Xing"',
    // 其他中文字体
    'kaiti': '"KaiTi"',
    'fangsong': '"FangSong"',
    'xiaowei': '"ZCOOL XiaoWei"',
    'qingke': '"ZCOOL QingKe HuangYou"',
    // 英文字体
    'lobster': '"Lobster"',
    'pacifico': '"Pacifico"',
    'dancing': '"Dancing Script"',
    'playfair': '"Playfair Display"',
    'greatvibes': '"Great Vibes"'
};
const BG_KEY = 'reader3_bg_image';
const BG_OPACITY_KEY = 'reader3_bg_opacity';

// 存储权限或空间不足时，阅读控件和后续章节导航仍应正常初始化。
function readAppearance(key) {
    try { return localStorage.getItem(key); } catch { return null; }
}

let storageWarningShown = false;
function saveAppearance(key, value) {
    try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
    } catch {
        if (!storageWarningShown) showMessage('warn', '无法保存阅读设置，本次修改仅在本页生效');
        storageWarningShown = true;
    }
}

let currentTheme = 'light';
function setTheme(theme, persist = true) {
    const button = document.getElementById('btn-theme-' + (theme === 'eye-care' ? 'eye' : theme));
    if (!button) return;
    document.body.classList.remove('theme-' + currentTheme);
    if (theme !== 'light') document.body.classList.add('theme-' + theme);
    currentTheme = theme;
    document.querySelectorAll('[id^="btn-theme-"]').forEach(btn => {
        btn.classList.remove('active');
    });
    button.classList.add('active');
    if (persist) saveAppearance(THEME_KEY, theme);
}

// 重新排版后，原来的 scrollTop 或百分比可能落在完全不同的段落。
function changeTypography(apply) {
    const main = document.getElementById('main');
    if (!main.scrollTop) return apply();
    const book = document.getElementById('book-content');
    const bounds = book.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2;
    const padding = parseFloat(getComputedStyle(main).scrollPaddingTop) || 0;
    const y = (main.offsetTop || 0) + (padding + main.clientHeight) / 2;
    const caret = document.caretPositionFromPoint?.(x, y);
    const range = caret ? document.createRange() : document.caretRangeFromPoint?.(x, y);
    if (caret) {
        range.setStart(caret.offsetNode, caret.offset);
        range.collapse(true);
    }
    if (!range || !book.contains(range.startContainer)) return apply();
    const before = range.getBoundingClientRect();
    apply();
    const after = range.getBoundingClientRect();
    if (before.height && after.height) main.scrollTop += after.top - before.top;
}

function setFont(fontKey, persist = true) {
    if (!Object.hasOwn(FONT_MAP, fontKey)) fontKey = 'serif';
    changeTypography(() => document.documentElement.style.setProperty('--content-font', FONT_MAP[fontKey]));
    const select = document.getElementById('font-select');
    if (select && select.value !== fontKey) select.value = fontKey;
    if (persist) saveAppearance(FONT_KEY, fontKey);
}

function backgroundImageUrl(raw) {
    let clean = (raw || '').trim();
    if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
        clean = clean.slice(1, -1).trim();
    }
    if (!clean) return '';
    if (/^(https?:|data:|blob:|\/)/i.test(clean)) return clean;
    if (/^[a-zA-Z]:[\\/]/.test(clean) || clean.startsWith('\\\\')) {
        return '/api/local-image?path=' + encodeURIComponent(clean);
    }
    return clean;
}

function applyReaderBackground(url) {
    const root = document.documentElement;
    if (url) {
        root.style.backgroundImage = 'url(' + JSON.stringify(url) + ')';
        root.style.backgroundSize = 'cover';
        root.style.backgroundPosition = 'center';
        root.style.backgroundRepeat = 'no-repeat';
        root.style.backgroundAttachment = 'fixed';
        document.body.classList.add('has-bg-image');
    } else {
        root.style.backgroundImage = '';
        root.style.backgroundSize = '';
        root.style.backgroundPosition = '';
        root.style.backgroundRepeat = '';
        root.style.backgroundAttachment = '';
        document.body.classList.remove('has-bg-image');
    }
}

let bgInputTimer = null;
let bgRevision = 0;
function queueBgImage(url) {
    bgRevision++;
    clearTimeout(bgInputTimer);
    bgInputTimer = setTimeout(() => setBgImage(url), 300);
}

function setBgImage(url, persist = true) {
    clearTimeout(bgInputTimer);
    const revision = ++bgRevision;
    const clean = (url || '').trim().replace(/^["']|["']$/g, '');
    if (!clean) {
        applyReaderBackground('');
        if (persist) saveAppearance(BG_KEY, null);
        return;
    }
    const source = backgroundImageUrl(clean);
    const localFile = /^[a-zA-Z]:[\\/]/.test(clean) || clean.startsWith('\\\\');
    const probe = new Image();
    probe.onload = function() {
        if (revision !== bgRevision) return;
        applyReaderBackground(source);
        if (persist) saveAppearance(BG_KEY, clean);
    };
    probe.onerror = function() {
        if (revision !== bgRevision) return;
        showMessage('error', localFile ? '找不到这张图片，请检查路径是否正确。' : '背景图打不开。请填写图片文件的地址，网页链接无法显示。');
    };
    probe.src = source;
}

function setBgOpacity(val, persist = true) {
    const value = parseFloat(val);
    const v = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0.45;
    document.documentElement.style.setProperty('--bg-image-opacity', String(v));
    if (persist) saveAppearance(BG_OPACITY_KEY, String(v));
    const slider = document.getElementById('bg-opacity');
    if (slider && slider.value !== String(v)) slider.value = String(v);
}

function clearBgImage() {
    document.getElementById('bg-url').value = '';
    setBgImage('');
}

function restoreThemeAndFont() {
    setTheme(readAppearance(THEME_KEY) || 'light', false);
    setFont(readAppearance(FONT_KEY) || 'serif', false);
    const bgInput = document.getElementById('bg-url');
    if (!bgInput) return;
    const savedBg = readAppearance(BG_KEY) || '';
    setBgImage(savedBg, false);
    setBgOpacity(readAppearance(BG_OPACITY_KEY), false);
    if (savedBg) bgInput.value = savedBg;
}

// 恢复主题&字体
restoreThemeAndFont();

// === 字号控制 ===
const FONT_SIZE_KEY = 'reader3_fontsize';
const contentEl = document.querySelector('.content-container');
let currentFontSize = 1.15;

function setFontSize(size, persist = true) {
    currentFontSize = Number.isFinite(size) ? Math.max(0.8, Math.min(2, size)) : 1.15;
    changeTypography(() => { contentEl.style.fontSize = currentFontSize + 'em'; });
    document.getElementById('font-size-display').textContent = Math.round(currentFontSize * 100) + '%';
    if (persist) saveAppearance(FONT_SIZE_KEY, currentFontSize);
}

function adjustFont(delta) {
    setFontSize(currentFontSize + delta);
}

// 恢复字号设置
setFontSize(parseFloat(readAppearance(FONT_SIZE_KEY)), false);

// === 键盘导航 ===
document.addEventListener('keydown', (e) => {
    // 保留浏览器前进、返回、缩放、输入法和表单自己的键盘操作。
    if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey ||
        e.target.isContentEditable || e.target.closest?.('dialog, [popover], .toc-expand') ||
        ['INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY'].includes(e.target.tagName) ||
        (e.target.tagName === 'BUTTON' && e.key === ' ')) return;

    switch(e.key) {
        case 'ArrowLeft':
            if (!e.repeat && CHAPTER_INDEX > 0) {
                goToPrevChapter();
            }
            break;
        case 'ArrowRight':
            if (!e.repeat && CHAPTER_INDEX < TOTAL_CHAPTERS - 1) {
                goToNextChapter();
            }
            break;
        case '+':
        case '=':
            adjustFont(0.1);
            break;
        case '-':
            adjustFont(-0.1);
            break;
        case ' ':
            // 空格键切换播放/暂停
            if (!document.getElementById('tts-panel').classList.contains('visible')) toggleTTSPanel();
            if (ttsIsPlaying && !ttsIsPaused) {
                ttsPause();
            } else {
                ttsPlay();
            }
            e.preventDefault();
            break;
    }
});

// === 目录导航 ===
// spine 中保存的是 ebooklib 已解码的文件名，可能包含字面量 #、? 或 %。
function collapseEpubPath(path) {
    const parts = [];
    for (const part of String(path || '').replace(/\\/g, '/').split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') {
            if (parts.length) parts.pop();
            continue;
        }
        parts.push(part);
    }
    return parts.join('/');
}

const chapterIndices = new Map();
const chaptersByName = new Map();
spineHrefs.forEach((href, index) => {
    const path = collapseEpubPath(href);
    if (!path || chapterIndices.has(path)) return;
    chapterIndices.set(path, index);
    const name = path.split('/').pop();
    if (!chaptersByName.has(name)) chaptersByName.set(name, []);
    chaptersByName.get(name).push(path);
});
const currentPath = collapseEpubPath(CURRENT_HREF);
const currentDirectory = currentPath.slice(0, currentPath.lastIndexOf('/') + 1);

function spineIndexForHref(path, fromToc) {
    // 正文相对于当前章节，目录相对于书根。先尝试完整路径，最后才兼容缺失的目录前缀。
    const target = collapseEpubPath(path);
    if (!target) return undefined;
    const resolved = fromToc || path.startsWith('/') ? target : collapseEpubPath(currentDirectory + path);
    const exact = chapterIndices.get(resolved) ?? chapterIndices.get(target);
    if (exact !== undefined) return exact;
    const matches = chaptersByName.get(target.split('/').pop());
    if (!matches) return undefined;
    if (matches.length === 1) return chapterIndices.get(matches[0]);
    for (const candidate of new Set([resolved, target])) {
        const suffix = matches.filter(p => p.endsWith('/' + candidate) || candidate.endsWith('/' + p));
        if (suffix.length === 1) return chapterIndices.get(suffix[0]);
    }
    return undefined;
}

function initEpubLink(link, fromToc) {
    const href = (fromToc ? link.dataset.target : link.getAttribute('href')).trim();
    if (!href || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return;
    const hashAt = href.indexOf('#');
    const fragment = hashAt < 0 ? '' : href.slice(hashAt);
    let path = (hashAt < 0 ? href : href.slice(0, hashAt)).split('?')[0];
    try { path = decodeURIComponent(path); } catch { /* 保留文件名中的非转义百分号 */ }
    const index = path ? spineIndexForHref(path.replace(/\\/g, '/'), fromToc) : CHAPTER_INDEX;
    if (index === undefined) {
        link.setAttribute('href', '#');
        link.addEventListener('click', e => {
            e.preventDefault();
            showMessage('error', '无法跳转到: ' + href);
        });
        return;
    }
    // 保留真实链接，让浏览器处理编码锚点、脚注往返历史和在新标签页打开。
    const sameChapter = index === CHAPTER_INDEX;
    link.setAttribute('href', sameChapter ? (fragment || '#book-content') : bookReadUrl(index) + fragment);
    if (fromToc) link.classList.toggle('active', sameChapter);
}

document.querySelectorAll('#sidebar .toc-link[data-target]').forEach(link => initEpubLink(link, true));
document.querySelectorAll('#book-content a[href]').forEach(link => initEpubLink(link, false));

// === TTS 朗读功能 ===
const TTS_ENGINE_KEY = 'reader3_tts_engine';
// 用 localStorage 控制“整本书籍只弹一次”
const RESUME_SHOWN_KEY = 'reader3_resume_shown_once_' + mainEl.dataset.progressKey;
let ttsParagraphs = [];
let ttsCurrentIndex = 0;
let ttsIsPlaying = false;
let ttsIsPaused = false;
let pausedSelection = null;
let playbackRevision = 0;
let ttsStopping = null;
let playbackFailure = null;
let requestedStart = null;
let ttsAutoAdvance = true;
let ttsSkipToc = true;
let ttsSkipCopyright = true;
let TTS_PRELOAD_COUNT = -1;
let MIMO_CONCURRENCY = 1;
window.ttsPlay = ttsPlay;
window.ttsPause = ttsPause;
window.ttsStop = ttsStop;
window.toggleTTSPanel = toggleTTSPanel;
window.onTTSEngineChange = onTTSEngineChange;

Reader.tts = Reader.tts || {};
Reader.tts.paragraphs = ttsParagraphs;
Reader.tts.currentIndex = () => ttsCurrentIndex;
Reader.tts.isPlaying = () => ttsIsPlaying;
Reader.tts.setAutoAdvance = (v) => { ttsAutoAdvance = !!v; };

function onTTSEngineChange() {
    saveTTSSettings();
    applySpeechChange();
}

function applySpeechChange() {
    window.stopMimoPreview?.();
    // 换引擎或音色时作废正在等待的进度查询和旧队列，保留实际听到的段落。
    playbackRevision++;
    if (ttsIsPlaying || playbackFailure) {
        const index = playbackFailure ? playbackFailure.index : ttsCurrentIndex;
        ttsStop(false, '声音设置已更新，点击播放继续');
        requestedStart = { index, autoAdvance: false };
    } else {
        updateTTSStatus('声音设置已更新');
    }
}

function syncReaderChrome() {
    window.Listening?.syncControls();
    const open = document.getElementById('tts-panel').classList.contains('visible');
    document.getElementById('btn-tts').setAttribute('aria-expanded', open);
    const engine = document.getElementById('tts-engine');
    document.getElementById('engine-label').textContent = engine.selectedOptions[0].textContent;
}

function toggleTTSPanel() {
    const open = document.getElementById('tts-panel').classList.toggle('visible');
    if (open && !ttsParagraphs.length) initTTSParagraphs(true);
    syncReaderChrome();
}

// 需要跳过的元素选择器（注释、注脚、页码等非正文内容）
const TTS_SKIP_SELECTORS = [
    'sup',                    // 上标（通常是注脚引用）
    'sub',                    // 下标
    '.footnote',              // 注脚
    '.footnote-ref',          // 注脚引用
    '.annotation',            // 注释
    '.note',                  // 注释
    '.endnote',               // 尾注
    '.sidenote',              // 边注
    'aside',                  // 旁注
    'figcaption',             // 图片说明
    '.caption',               // 说明文字
    '.page-number',           // 页码
    '.pagenum',               // 页码
    '.calibre4',              // Calibre 注脚样式
    '[role="doc-noteref"]',   // EPUB3 注脚引用
    '[role="doc-footnote"]',  // EPUB3 注脚
    '[role="doc-endnote"]',   // EPUB3 尾注
    '[epub\\:type="noteref"]', // EPUB 注脚引用
    '[epub\\:type="footnote"]', // EPUB 注脚
    'rt',                     // Ruby 注音（日文等）
    'rp',                     // Ruby 括号
];

// 段落元素选择器
const TTS_PARAGRAPH_SELECTORS = 'p, div, h1, h2, h3, h4, h5, h6, li, blockquote, td, th';

function shouldSkipElement(element) {
    // 检查元素或其祖先是否匹配跳过选择器
    for (const selector of TTS_SKIP_SELECTORS) {
        try {
            if (element.matches && element.matches(selector)) {
                return true;
            }
            if (element.closest && element.closest(selector)) {
                return true;
            }
        } catch (e) {
            // 选择器语法错误时忽略
        }
    }

    // 特殊检查：包含 sup/sub 的链接（注脚链接）
    if (element.tagName === 'A') {
        if (element.querySelector('sup, sub, .calibre4')) {
            return true;
        }
        // 检查 href 是否指向注脚
        const href = element.getAttribute('href') || '';
        if (href.includes('#zhu') || href.includes('#note') || href.includes('#fn')) {
            return true;
        }
    }

    return false;
}

function cleanTextForTTS(text) {
    // 清理文本中的注脚标记和多余空格
    return text
        .replace(/\[\d{1,3}\]/g, '')       // [1], [2] 等注脚
        .replace(/\(\d{1,3}\)/g, '')       // (1), (2) 等注脚，保留 (2017) 这种年份
        .replace(/\*+/g, ' ')              // *, ** 等
        .replace(/†+/g, ' ')               // †, †† 等
        .replace(/‡+/g, ' ')               // ‡, ‡‡ 等
        .replace(/(\S)\s+\d{1,3}$/g, '$1') // 段末单独的注脚数字，不删 ISBN、年份末位
        .replace(/[\r\n]+/g, ' ')          // 换行符替换为空格
        .replace(/\s+/g, ' ')              // 合并多个空格为一个
        // 日期格式转换：2017-11-01 -> 2017年11月1日
        .replace(/(\d{4})-(\d{1,2})-(\d{1,2})/g, (match, year, month, day) => {
            return year + '年' + parseInt(month) + '月' + parseInt(day) + '日';
        })
        // 日期格式转换：2017/11/01 -> 2017年11月1日
        .replace(/(\d{4})\/(\d{1,2})\/(\d{1,2})/g, (match, year, month, day) => {
            return year + '年' + parseInt(month) + '月' + parseInt(day) + '日';
        })
        // 日期格式转换：2017.11.01 -> 2017年11月1日
        .replace(/(\d{4})\.(\d{1,2})\.(\d{1,2})/g, (match, year, month, day) => {
            return year + '年' + parseInt(month) + '月' + parseInt(day) + '日';
        })
        .trim();
}

function extractTextFromElement(element) {
    // 递归提取文本，跳过注脚等元素
    // 关键：跳过元素时，同时去掉其前后的空白
    let result = '';
    let skipNextWhitespace = false;

    for (const child of element.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
            let text = child.textContent;

            // 如果前一个元素被跳过，移除开头的空白
            if (skipNextWhitespace) {
                text = text.replace(/^[\s\r\n]+/, '');
                skipNextWhitespace = false;
            }

            // 添加文本（保留原始格式，后续统一清理）
            result += text;

        } else if (child.nodeType === Node.ELEMENT_NODE) {
            if (shouldSkipElement(child)) {
                // 跳过该元素
                // 同时去掉 result 末尾的空白（注脚前的空格也不要）
                result = result.replace(/[\s\r\n]+$/, '');
                // 标记下一个文本节点开头的空白也要跳过
                skipNextWhitespace = true;
            } else {
                // 递归提取子元素的文本
                let childText = extractTextFromElement(child);
                if (childText) {
                    result += childText;
                }
                skipNextWhitespace = false;
            }
        }
    }

    return result;
}

function initTTSParagraphs(doPreload = true) {
    const content = document.getElementById('book-content');

    // 按段落元素提取文本
    const SELECTORS = typeof window.TTS_PARAGRAPH_SELECTORS === 'string' ? window.TTS_PARAGRAPH_SELECTORS : 'p, div, h1, h2, h3, h4, h5, h6, li, blockquote, td, th';
    const paragraphElements = content.querySelectorAll(SELECTORS);

    ttsParagraphs.length = 0;

    paragraphElements.forEach(element => {
        // 跳过非正文元素（如注脚区域）
        if (shouldSkipElement(element)) {
            return;
        }

        // 跳过包含嵌套段落的元素（只处理最内层）
        const nestedParagraphs = element.querySelectorAll(SELECTORS);
        if (nestedParagraphs.length > 0) {
            return;
        }

        // 提取文本（跳过注脚等子元素）
        let text = extractTextFromElement(element);

        // 清理文本
        text = cleanTextForTTS(text);

        // 只添加有实际内容的段落（至少1个字符）
        if (text.length >= 1) {
            ttsParagraphs.push({
                text: text,
                node: element
            });
        }
    });
    window.ttsParagraphs = ttsParagraphs;
    try { UI.initImageRewrite(BOOK_ID); } catch {}

    updateTTSStatus('已准备 ' + ttsParagraphs.length + ' 个段落');

    // 应用待恢复的朗读位置
    if (pendingResumeParagraph !== null) {
        const target = pendingResumeParagraph;
        pendingResumeParagraph = null;
        if (Number.isSafeInteger(target) && target >= 0 && target < ttsParagraphs.length) {
            ttsCurrentIndex = target;
            requestedStart = { index: target, autoAdvance: false };
            highlightParagraph(target, 'locate');
            updateTTSProgress();
            updateTTSStatus('已定位到上次朗读位置');
            showMessage('success', `已定位到本章第 ${target + 1} 段`);
        } else {
            showMessage('warn', '保存的段落已不存在，请重新选择朗读起点');
        }
    }

    if (doPreload) {
        startPreloading();
    }
}

function highlightParagraph(index, behavior = 'smooth') {
    if (window.UI && typeof UI.highlight === 'function') { try { UI.highlight(index, behavior); return; } catch {} }
    document.querySelectorAll('.tts-highlight').forEach(el => el.classList.remove('tts-highlight'));
    const para = ttsParagraphs[index];
    if (!para) return;
    para.node.classList.add('tts-highlight');
    if (behavior !== 'locate' && document.getElementById('tts-follow')?.checked === false) return;
    window.ReadingPosition?.ignoreScroll?.();
    para.node.scrollIntoView({ behavior: behavior === 'auto' || behavior === 'locate' ? 'auto' : 'smooth', block: 'center' });
}

let progressSaveErrorShown = false;

async function saveProgressToServer(chapterIdx, paragraphIdx, manual = false) {
    const revision = playbackRevision;
    try {
        const resp = await fetch('/api/progress', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                book_id: BOOK_ID,
                directory: BOOK_DIR,
                progress_key: mainEl.dataset.progressKey,
                chapter_index: chapterIdx,
                chapter_href: spineHrefs[chapterIdx],
                paragraph_index: paragraphIdx
            })
        });
        if (resp.status === 401 && window.Reader?.serverTtsConfig?.lan) {
            // 本地缓存可能命中，第一次发现配对失效的请求也可能是进度保存。
            if (!manual && ttsIsPlaying && revision === playbackRevision &&
                globalCurrentPlayingIndex === paragraphIdx) {
                stopForFailure(new Error('LAN_PAIRING_EXPIRED:配对已过期'), paragraphIdx);
            } else if (manual) {
                showMessage('warn', '配对已过期，未保存进度，请重新配对');
            }
            return false;
        }
        if (resp.status === 409) {
            if (manual || !progressSaveErrorShown) showMessage('warn', '书籍已变更，未保存朗读进度，请重新打开书籍');
            progressSaveErrorShown = true;
            return false;
        }
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        document.getElementById('tts-resume-btn').style.display = '';
        progressSaveErrorShown = false;
        return true;
    } catch (e) {
        console.log('保存朗读进度失败:', e);
        if (manual || !progressSaveErrorShown) {
            progressSaveErrorShown = true;
            showMessage('warn', '保存朗读进度失败，请重试');
        }
        return false;
    }
}

function canResume(data) {
    return Number.isSafeInteger(data?.chapter_index) && data.chapter_index >= 0 &&
        data.chapter_index < TOTAL_CHAPTERS && Number.isSafeInteger(data.paragraph_index ?? 0) &&
        (data.paragraph_index ?? 0) >= 0;
}

async function maybeRestoreProgress() {
    try {
        const resp = await fetch('/api/progress?' + progressQuery());
        if (resp.status === 401 && SERVER_TTS_CONFIG.lan) return { expired: true };
        if (!resp.ok) return;
        const data = await resp.json();
        if (!canResume(data)) return;
        const savedChapter = data.chapter_index;
        const savedPara = data.paragraph_index ?? 0;
        const btn = document.getElementById('tts-resume-btn');
        if (btn) {
            btn.style.display = '';
        }
        if (SKIP_RESUME_PROMPT) return data;
        try {
            if (localStorage.getItem(RESUME_SHOWN_KEY)) return;
            localStorage.setItem(RESUME_SHOWN_KEY, '1');
        } catch { /* 浏览器禁用存储时仍可使用服务端的朗读进度。 */ }
        if (savedChapter === CHAPTER_INDEX) {
            showMessage('info', `检测到上次朗读进度：本章第 ${savedPara + 1} 段，可在朗读控制中点击“上次进度”恢复`);
        } else {
            showMessage('info', `检测到上次朗读进度：第 ${savedChapter + 1} 章，可在朗读控制中点击“上次进度”跳转`);
        }
    } catch (e) {
        console.log('读取朗读进度失败:', e);
        showMessage('error', '读取朗读进度失败: ' + e.message);
    }
}

async function resumeFromLastProgress() {
    const revision = playbackRevision;
    try {
        const resp = await fetch('/api/progress?' + progressQuery());
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const data = await resp.json();
        if (revision !== playbackRevision) return;
        if (!canResume(data)) {
            showMessage('info', '当前书籍暂无可恢复的朗读进度');
            return;
        }
        const savedChapter = data.chapter_index;
        const savedPara = data.paragraph_index ?? 0;
        if (savedChapter === CHAPTER_INDEX && ttsParagraphs.length && savedPara >= ttsParagraphs.length) {
            showMessage('warn', '保存的段落已不存在，请重新选择朗读起点');
            return;
        }
        // 定位到上次进度时丢弃旧音频和暂停选段。清理期间的新操作优先。
        const restoring = ++playbackRevision;
        await ensurePlaybackStopped();
        if (restoring !== playbackRevision) return;
        showPlaybackFailure(null);
        requestedStart = null;
        if (savedChapter === CHAPTER_INDEX) {
            pendingResumeParagraph = savedPara;
            initTTSParagraphs(false);
        } else {
            window.location.href = bookReadUrl(savedChapter, { resume: '1', para: savedPara });
        }
    } catch (e) {
        if (revision !== playbackRevision) return;
        showMessage('error', '读取朗读进度失败: ' + e.message);
    }
}

// === TTS 设置管理 ===
const TTS_SETTINGS_KEY = 'reader3_tts_settings';

function toggleTTSSettings() {
    const dialog = document.getElementById('voice-dialog');
    if (dialog.open) return dialog.close();
    updateEngineSettingsVisibility();
    document.getElementById('settings-status').textContent = '';
    dialog.showModal();
    window.DiskCache?.refresh();
}

function updateEngineSettingsVisibility() {
    window.Settings?.updateVisibility();
}

let mimoPreview = null;
const mimoPreviewText = document.getElementById('mimo-preview-text');
mimoPreviewText.placeholder = '你好，欢迎使用朗读功能。愿你在书页之间，享受一段安静的时光。';

function onMimoPreviewInput() {
    // 改写文案只让云端试听失效，听本地原声时不打断播放。
    if (mimoPreview && !mimoPreview.controller) stopMimoPreview();
    Settings.setDesignPreview(null);
}

function resetMimoPreviewText() {
    if (!mimoPreviewText.value) return;
    mimoPreviewText.value = '';
    onMimoPreviewInput();
}

function closeMimoPreview() {
    stopMimoPreview();
    mimoPreviewText.value = '';
    document.getElementById('mimo-preview-options').open = false;
}

function stopMimoPreview() {
    if (!mimoPreview) return;
    const { ctx, button, label, controller } = mimoPreview;
    mimoPreview = null;
    button.textContent = label;
    if (controller) controller.abort();
    else window.TTS.abortFetchWorker();
    ctx.close().catch(() => {});
    updateTTSStatus('试听已结束');
}

async function previewMimo(button, original = false) {
    if (mimoPreview?.button === button) return stopMimoPreview();
    if (mimoPreview) stopMimoPreview();
    if (ttsIsPlaying || ttsStopping) return updateTTSStatus('请先停止朗读再试听');
    if (original && SERVER_TTS_CONFIG.lan) return;
    const error = Settings.mimoValidation();
    if (error) return updateTTSStatus(error);
    const text = mimoPreviewText.value.trim() || mimoPreviewText.placeholder;
    if (!original && text.length > 120) return updateTTSStatus('试听文案不能超过 120 字');
    // 试听和正文共用取音任务，旧的进度查询返回后不能再启动正文。
    playbackRevision++;
    const params = getTTSParams();
    const isDesign = document.getElementById('mimo-mode').value === 'design';
    if (isDesign) Settings.setDesignPreview(null);
    let ctx;
    try {
        ctx = new (window.AudioContext || window.webkitAudioContext)();
        const controller = original ? new AbortController() : null;
        mimoPreview = { ctx, button, label: button.textContent, controller };
        button.textContent = '取消试听';
        await ctx.resume();
        if (ctx !== mimoPreview?.ctx) return;
        let blob;
        if (original) {
            const id = new URLSearchParams(params).get('sample');
            const response = await fetch('/api/tts/mimo/samples/' + encodeURIComponent(id) + '/audio', {
                method: 'POST', signal: controller.signal,
            });
            if (!response.ok) await readTTSResponse(response);
            blob = await response.blob();
        } else {
            blob = await window.TTS.fetchAudioViaWorker(-1, {
                text, ttsParams: params, preload: true,
            });
        }
        if (ctx !== mimoPreview?.ctx) return;
        const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
        if (ctx !== mimoPreview?.ctx) return;
        const source = ctx.createBufferSource();
        source.buffer = audio;
        source.playbackRate.value = original ? 1 : mimoSpeed();
        source.connect(ctx.destination);
        source.onended = () => { if (ctx === mimoPreview?.ctx) stopMimoPreview(); };
        button.textContent = '停止试听';
        updateTTSStatus(original ? '正在播放参考音频原声' : '正在试听 MiMo 音色');
        source.start();
        if (isDesign && params === getTTSParams()) Settings.setDesignPreview(blob);
    } catch (error) {
        if (ctx && ctx !== mimoPreview?.ctx) return;
        stopMimoPreview();
        if (original) return updateTTSStatus('原声播放失败，' + error.message);
        handleTTSError(error);
    }
}

function saveTTSSettings() {
    try {
        Settings.save();
        return true;
    } catch (e) {
        showMessage('warn', '朗读设置无法保存到浏览器，请检查本地存储空间和权限');
        return false;
    }
}

// GPT-SoVITS 语言选项 (V1/V2 版本不同)
const GPTSOVITS_LANG_V1 = {
    '中文': 'all_zh',
    '英文': 'en',
    '日文': 'all_ja',
    '中英混合': 'zh',
    '日英混合': 'ja',
    '多语种混合': 'auto'
};

const GPTSOVITS_LANG_V2 = {
    '中文': 'all_zh',
    '英文': 'en',
    '日文': 'all_ja',
    '粤语': 'all_yue',
    '韩文': 'all_ko',
    '中英混合': 'zh',
    '日英混合': 'ja',
    '粤英混合': 'yue',
    '韩英混合': 'ko',
    '多语种混合': 'auto',
    '多语种混合(粤语)': 'auto_yue'
};

function updateGPTSoVITSLangOptions() {
    const version = document.getElementById('gptsovits-version').value;
    const langMap = version === 'v1' ? GPTSOVITS_LANG_V1 : GPTSOVITS_LANG_V2;

    const textLangSelect = document.getElementById('gptsovits-text-lang');
    const promptLangSelect = document.getElementById('gptsovits-prompt-lang');

    // 保存当前值
    const currentTextLang = textLangSelect.value;
    const currentPromptLang = promptLangSelect.value;

    // 清空并重新填充
    textLangSelect.innerHTML = '';
    promptLangSelect.innerHTML = '';

    for (const [label, value] of Object.entries(langMap)) {
        textLangSelect.add(new Option(label, value));
        promptLangSelect.add(new Option(label, value));
    }

    // 恢复之前的值（如果存在）
    if ([...textLangSelect.options].some(o => o.value === currentTextLang)) {
        textLangSelect.value = currentTextLang;
    } else {
        textLangSelect.value = 'all_zh'; // 默认中文
    }
    if ([...promptLangSelect.options].some(o => o.value === currentPromptLang)) {
        promptLangSelect.value = currentPromptLang;
    } else {
        promptLangSelect.value = 'all_zh';
    }
}

// GPT-SoVITS 辅助函数
function resetGPTSoVITSSettings() {
    document.getElementById('gptsovits-url').value = 'http://127.0.0.1:9880';
    document.getElementById('gptsovits-version').value = 'v2';
    document.getElementById('gptsovits-method').value = 'POST';
    document.getElementById('gptsovits-streaming').checked = true;  // 默认开启流式
    document.getElementById('gptsovits-ref').value = '';
    document.getElementById('gptsovits-prompt').value = '';
    updateGPTSoVITSLangOptions();
    document.getElementById('gptsovits-text-lang').value = 'all_zh';
    document.getElementById('gptsovits-prompt-lang').value = 'all_zh';
    document.getElementById('gptsovits-top-k').value = 5;
    document.getElementById('gptsovits-top-p').value = 1;
    document.getElementById('gptsovits-temperature').value = 1;
    document.getElementById('gptsovits-text-split').value = 'cut5';
    document.getElementById('gptsovits-speed').value = 1;
    document.getElementById('gptsovits-speed-value').textContent = '1x';
    document.getElementById('gptsovits-repetition').value = 1.35;
    document.getElementById('gptsovits-seed').value = -1;
    document.getElementById('gptsovits-parallel').checked = true;
    document.getElementById('gptsovits-split-bucket').checked = true;
    document.getElementById('gptsovits-batch-size').value = 1;
    document.getElementById('gptsovits-sample-steps').value = 32;
    document.getElementById('gptsovits-gpt-path').value = '';
    document.getElementById('gptsovits-sovits-path').value = '';
    saveTTSSettings();
}

// 页面加载时初始化 GPT-SoVITS 语言选项
function initGPTSoVITSOptions() {
    updateGPTSoVITSLangOptions();
}

// GPT-SoVITS 模型预设选择
function selectGPTPreset(value) {
    if (value) {
        document.getElementById('gptsovits-gpt-path').value = value;
        saveTTSSettings();
    }
}

function selectSoVITSPreset(value) {
    if (value) {
        document.getElementById('gptsovits-sovits-path').value = value;
        saveTTSSettings();
    }
}

// 浏览器只能提供目录名。同名目录可能属于不同的工作区。
let cachedModelDirPath = '';
let cachedModelDirHandle = null;

async function chooseModelDirectory(handle) {
    if (handle && await cachedModelDirHandle?.isSameEntry?.(handle)) return cachedModelDirPath;
    const current = document.getElementById('gptsovits-model-dir').value;
    const path = (await Dialogs.prompt({
        title: '设置模型目录',
        message: handle ? '已选择文件夹「' + handle.name + '」，请补全它在服务器上的路径。' : '',
        label: '完整目录路径', value: current || cachedModelDirPath, action: '使用此目录',
    }))?.trim().replace(/^["']|["']$/g, '');
    if (!path) return;
    cachedModelDirPath = path;
    cachedModelDirHandle = handle;
    return path;
}

async function browseModelPath(type) {
    const inputId = type === 'gpt' ? 'gptsovits-gpt-path' : 'gptsovits-sovits-path';
    const ext = type === 'gpt' ? '.ckpt' : '.pth';

    try {
        const dirHandle = await window.showDirectoryPicker();
        const files = [];

        // 扫描目录中的模型文件
        for await (const entry of dirHandle.values()) {
            if (entry.kind === 'file' && entry.name.toLowerCase().endsWith(ext)) {
                files.push(entry.name);
            }
        }

        if (files.length === 0) {
            showMessage('warn', `该目录中没有找到 ${ext} 模型文件`);
            return;
        }

        const dirPath = await chooseModelDirectory(dirHandle);
        if (!dirPath) return;

        // 选择文件
        let fileName;
        if (files.length === 1) {
            fileName = files[0];
        } else {
            fileName = await Dialogs.prompt({
                title: '选择模型文件', message: dirPath, label: '文件名',
                choices: files, value: files[0], action: '选择',
            });
            if (!fileName || !files.includes(fileName)) return;
        }

        let fullPath = dirPath;
        if (!fullPath.endsWith('/') && !fullPath.endsWith('\\')) {
            fullPath += '/';
        }
        fullPath += fileName;
        document.getElementById(inputId).value = fullPath;
        saveTTSSettings();
    } catch (e) {
        if (e.name !== 'AbortError') {
            console.log('选择模型文件失败:', e);
            showMessage('error', '选择模型文件失败: ' + e.message);
        }
    }
}

// 浏览模型扫描目录
async function browseModelDir() {
    try {
        const dirHandle = window.showDirectoryPicker ? await window.showDirectoryPicker() : null;
        const dirPath = await chooseModelDirectory(dirHandle);
        if (!dirPath) return;

        document.getElementById('gptsovits-model-dir').value = dirPath;
        saveTTSSettings();
        loadTrainedModels();
    } catch (e) {
        if (e.name !== 'AbortError') {
            console.log('选择目录失败:', e);
            showMessage('error', '选择目录失败: ' + e.message);
        }
    }
}

// 加载训练好的模型列表
let modelScanRevision = 0;

function renderTrainedModels(type, models) {
    const select = document.getElementById('gptsovits-' + type + '-trained');
    select.innerHTML = '<option value="">-- 训练模型 (' + models.length + ') --</option>';
    for (const model of models) {
        const option = document.createElement('option');
        option.value = model.path;
        option.textContent = model.name;
        select.appendChild(option);
    }
}

async function loadTrainedModels() {
    const revision = ++modelScanRevision;
    const input = document.getElementById('gptsovits-model-dir');
    const modelDir = input.value.trim() || '.';
    const current = () => revision === modelScanRevision && (input.value.trim() || '.') === modelDir;
    renderTrainedModels('gpt', []);
    renderTrainedModels('sovits', []);
    try {
        const url = '/api/gptsovits/models?model_dir=' + encodeURIComponent(modelDir);
        const data = await readTTSResponse(await fetch(url, { cache: 'no-store' }));
        if (!current()) return;
        if (!Array.isArray(data.gpt_models) || !Array.isArray(data.sovits_models)) {
            throw new Error('模型列表格式错误');
        }
        renderTrainedModels('gpt', data.gpt_models);
        renderTrainedModels('sovits', data.sovits_models);
    } catch (e) {
        if (current()) showMessage('error', '加载模型列表失败：' + e.message);
    }
}

// 两类权重共用同一推理服务，切换时先结束旧模型的播放和预加载。
let gptWeightChangePending = false;

function setGPTWeights() {
    return changeModelWeights('gpt', 'GPT');
}

function setSoVITSWeights() {
    return changeModelWeights('sovits', 'SoVITS');
}

async function changeModelWeights(type, label) {
    if (gptWeightChangePending) {
        showMessage('warn', '正在切换模型，请稍候');
        return;
    }
    const path = document.getElementById('gptsovits-' + type + '-path').value.trim();
    const apiUrl = document.getElementById('gptsovits-url').value.trim();
    if (!apiUrl || !path) {
        showMessage('warn', !apiUrl ? '请先配置 GPT-SoVITS API 地址' : '请输入 ' + label + ' 模型路径');
        return;
    }
    gptWeightChangePending = true;
    try {
        if (ttsIsPlaying) {
            await ttsStop();
            showMessage('info', '已停止本次朗读，切换模型后请重新开始朗读');
        }
        const params = new URLSearchParams({ api_url: apiUrl, weights_path: path });
        const url = '/api/gptsovits/set_' + type + '_weights?' + params;
        const data = await readTTSResponse(await fetch(url, { cache: 'no-store' }));
        if (data.success !== true) throw new Error('服务未确认切换结果');
        Settings.markGPTModelChanged(apiUrl);
        showMessage('success', label + ' 模型切换成功');
    } catch (e) {
        showMessage('error', label + ' 模型切换失败：' + e.message);
    } finally {
        gptWeightChangePending = false;
    }
}

async function readTTSResponse(response) {
    let data;
    try { data = await response.json(); } catch { throw new Error('服务响应格式错误 (HTTP ' + response.status + ')'); }
    if (!response.ok || !data || data.success === false) {
        const detail = data?.detail ?? data?.message;
        const message = Array.isArray(detail) ? detail.map(e => e.msg).join('，') : detail?.message || detail;
        throw new Error(message || 'HTTP ' + response.status);
    }
    return data;
}

// GPT-SoVITS 服务控制 (通过代理避免跨域)
async function gptsovitsControl(command) {
    const apiUrl = document.getElementById('gptsovits-url').value.trim();
    if (command === 'exit' && !await Dialogs.confirm({
        title: '停止 GPT-SoVITS 服务？', message: '正在生成的语音可能会中断。',
        action: '停止服务', danger: true,
    })) return;
    try {
        const params = new URLSearchParams({ api_url: apiUrl, command });
        const data = await readTTSResponse(await fetch('/api/gptsovits/control?' + params, { cache: 'no-store' }));
        if (data.success !== true) throw new Error('服务未确认命令');
        showMessage('success', command === 'restart' ? '已发送重启命令' : '已发送停止命令');
    } catch (e) {
        showMessage('warn', '未能确认命令执行结果：' + e.message);
    }
}

// 页面加载时尝试加载训练模型列表
if (!window.Reader?.serverTtsConfig?.lan) setTimeout(loadTrainedModels, 1000);

// 缓存的目录路径
let cachedAudioDirPath = '';
let cachedAudioDirHandle = null;
let refDirRevision = 0;
let choosingRefDir = false;
let savedRefs = SERVER_SAVED_REFS.slice();
let dirRefs = [];
let pendingResumeParagraph = /^\d+$/.test(RESUME_PARAM) ? Number(RESUME_PARAM) : null;

// 浏览参考音频文件（文件选择器）
async function browseRefAudioFile() {
    try {
        const [fileHandle] = await window.showOpenFilePicker({
            multiple: false,
            types: [{
                description: '音频文件',
                accept: { 'audio/*': ['.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac'] }
            }]
        });
        const file = await fileHandle.getFile();
        const fileName = file.name;
        const uploadFlag = !!document.getElementById('tts-upload-to-server')?.checked;
        if (uploadFlag) {
            const formData = new FormData();
            formData.append('file', file, file.name);
            const resp = await fetch('/api/tts/upload-ref', {
                method: 'POST',
                body: formData
            });
            const data = await resp.json();
            if (!resp.ok || !data.path) {
                showMessage('error', data.detail || '上传参考音频失败');
                return;
            }
            const path = data.path;
            document.getElementById('gptsovits-ref').value = path;
            const nameWithoutExt = fileName.replace(/\.[^/.]+$/, '');
            document.getElementById('gptsovits-prompt').value = nameWithoutExt;
            savedRefs = data.refs || [{ path, prompt: nameWithoutExt }, ...savedRefs];
            renderRefList();
            saveTTSSettings();
        } else {
            const defaultPath = cachedAudioDirPath || '';
            const inputPath = await Dialogs.prompt({
                title: '设置参考音频路径',
                message: '已选择「' + fileName + '」。可直接粘贴包含文件名的完整路径。',
                label: '文件所在目录', value: defaultPath, action: '使用此音频',
            });
            if (!inputPath) return;
            let cleaned = inputPath.trim().replace(/^["']|["']$/g, '');
            if (cleaned.split(/[\\/]/).pop().toLowerCase() === fileName.toLowerCase()) {
                cleaned = cleaned.slice(0, -fileName.length);
            }
            cleaned = cleaned.replace(/[\\/]+$/, '');
            cachedAudioDirPath = cleaned;
            cachedAudioDirHandle = null;
            const fullPath = cleaned + '/' + fileName;
            document.getElementById('gptsovits-ref').value = fullPath;
            const nameWithoutExt = fileName.replace(/\.[^/.]+$/, '');
            document.getElementById('gptsovits-prompt').value = nameWithoutExt;
            addDirRef(fullPath, nameWithoutExt);
            saveTTSSettings();
        }
    } catch (e) {
        if (e.name !== 'AbortError') {
            console.log('选择音频文件失败:', e);
            showMessage('error', '选择参考音频失败，请检查文件或手动输入路径：' + e.message);
        }
    }
}

async function uploadIndexTTSAudio(target) {
    try {
        const [fileHandle] = await window.showOpenFilePicker({
            multiple: false,
            types: [{
                description: '音频文件',
                accept: { 'audio/*': ['.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac'] }
            }]
        });
        const file = await fileHandle.getFile();
        const fileName = file.name;
        const uploadFlag = !!document.getElementById('tts-upload-to-server')?.checked;
        if (uploadFlag) {
            const apiUrl = document.getElementById('indextts-url').value.trim();
            if (!apiUrl) {
                showMessage('error', '请先配置 IndexTTS2 API 地址');
                return;
            }
            const formData = new FormData();
            formData.append('file', file, file.name);
            const resp = await fetch('/api/tts/upload-indextts-ref?api_url=' + encodeURIComponent(apiUrl), {
                method: 'POST',
                body: formData
            });
            const data = await resp.json();
            if (!resp.ok || !data.path) {
                showMessage('error', data.detail || '上传参考音频失败');
                return;
            }
            const path = data.path;
            if (data.warning) showMessage('warn', data.warning);
            if (Array.isArray(data.refs)) {
                savedRefs = data.refs;
                renderRefList();
            }
            if (target === 'emo') {
                document.getElementById('indextts-emo').value = path;
            } else {
                document.getElementById('indextts-spk').value = path;
            }
            saveTTSSettings();
        } else {
            const inputEl = target === 'emo'
                ? document.getElementById('indextts-emo')
                : document.getElementById('indextts-spk');
            const defaultPath = (inputEl.value || '').trim();
            const inputPath = await Dialogs.prompt({
                title: '设置参考音频路径', message: '已选择「' + fileName + '」。',
                label: '文件在语音服务器上的完整路径', value: defaultPath, action: '使用此音频',
            });
            if (!inputPath) return;
            const cleaned = inputPath.trim().replace(/^["']|["']$/g, '');
            inputEl.value = cleaned;
            saveTTSSettings();
        }
    } catch (e) {
        if (e.name !== 'AbortError') {
            console.log('上传 IndexTTS 参考音频失败:', e);
            showMessage('error', '上传参考音频失败: ' + e.message);
        }
    }
}

// 路径由阅读器服务端核对，不把同名文件夹误认为上次选择的目录。
async function browseRefAudioDir() {
    if (choosingRefDir) return;
    choosingRefDir = true;
    try {
        const handle = window.showDirectoryPicker ? await window.showDirectoryPicker() : null;
        const same = cachedAudioDirHandle && handle && await cachedAudioDirHandle.isSameEntry(handle);
        const path = same ? cachedAudioDirPath : await Dialogs.prompt({
            title: '设置参考音频目录',
            message: handle ? '已选择文件夹「' + handle.name + '」。' : '',
            label: '语音服务使用的完整目录路径', value: cachedAudioDirPath, action: '使用此目录',
        });
        const base = path?.trim().replace(/^["']|["']$/g, '');
        if (!base) return;
        const revision = ++refDirRevision;
        const response = await fetch('/api/tts/ref-dir', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dir_path: base })
        });
        if (revision !== refDirRevision) return;
        // 阅读器和语音服务可以分开部署。仅在本页使用浏览器能读取的目录。
        if (response.status === 400 && handle) {
            const files = [];
            for await (const entry of handle.values()) {
                if (entry.kind === 'file' && /\.(mp3|wav|flac|ogg|m4a|aac)$/i.test(entry.name)) {
                    files.push(entry.name);
                }
            }
            if (revision !== refDirRevision) return;
            if (files.length) {
                const prefix = /[\\/]$/.test(base) ? base : base + '/';
                dirRefs = files.sort().map(name => ({
                    path: prefix + name, prompt: name.replace(/\.[^.]+$/, ''), source: 'dir'
                }));
                renderRefList();
                showMessage('warn', '阅读器无法读取该路径，目录仅在本页使用，请确认语音服务能访问它');
                return;
            }
        }
        const data = await readTTSResponse(response);
        if (revision !== refDirRevision) return;
        cachedAudioDirHandle = handle;
        applyRefAudioDirectory(data);
        if (!dirRefs.length) showMessage('warn', '已保存目录，未找到支持的音频文件');
    } catch (e) {
        if (e.name !== 'AbortError') showMessage('error', '保存参考音频目录失败：' + e.message);
    } finally {
        choosingRefDir = false;
    }
}

function applyRefAudioDirectory(data) {
    cachedAudioDirPath = data.dir_path || '';
    dirRefs = data.files.map(f => ({ path: f.path, prompt: f.prompt, source: 'dir' }));
    renderRefList();
}

async function loadRefAudioDirFromConfig() {
    const revision = refDirRevision;
    try {
        const data = await readTTSResponse(await fetch('/api/tts/ref-dir'));
        if (revision !== refDirRevision) return;
        applyRefAudioDirectory(data);
        if (data.warning) showMessage('warn', data.warning);
    } catch (e) {
        if (revision === refDirRevision) showMessage('error', '加载参考音频目录失败：' + e.message);
    }
}

function addDirRef(path, prompt) {
    refDirRevision++;
    dirRefs = [{ path, prompt, source: 'dir' }, ...dirRefs.filter(r => r.path !== path)];
    renderRefList();
}

function renderRefList() {
    const select = document.getElementById('gptsovits-ref-list');
    const current = document.getElementById('gptsovits-ref').value;
    const prompt = document.getElementById('gptsovits-prompt').value;
    const savedPaths = new Set(savedRefs.map(r => r.path));
    const all = [
        ...savedRefs.map(r => ({ ...r, source: 'saved' })),
        ...dirRefs.filter(r => !savedPaths.has(r.path))
    ];
    select.innerHTML = '<option value="">-- 选择参考音频 --</option>';
    for (const item of all) {
        const opt = document.createElement('option');
        opt.value = item.path;
        const fileName = item.path.split(/[/\\]/).pop() || item.path;
        opt.textContent = (item.source === 'saved' ? '★ ' : '') +
            (item.prompt ? '[' + item.prompt + '] ' : '') + fileName;
        opt.dataset.prompt = item.prompt || '';
        opt.dataset.type = item.source;
        select.appendChild(opt);
        if (current === item.path && prompt === opt.dataset.prompt) opt.selected = true;
    }
    select.style.display = all.length ? 'block' : 'none';
}

async function saveCurrentRefToSaved() {
    const path = document.getElementById('gptsovits-ref').value.trim().replace(/^["']|["']$/g, '');
    const prompt = document.getElementById('gptsovits-prompt').value;
    if (!path) { showMessage('warn', '请先选择参考音频'); return; }
    try {
        const data = await readTTSResponse(await fetch('/api/tts/refs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path, prompt })
        }));
        savedRefs = data.refs;
        renderRefList();
        showMessage('success', '已加入常用列表');
    } catch (e) {
        showMessage('error', '保存失败：' + e.message);
    }
}

async function deleteSelectedSavedRef() {
    const select = document.getElementById('gptsovits-ref-list');
    const option = select.options[select.selectedIndex];
    if (!option || !option.value) return;
    if (option.dataset.type !== 'saved') {
        showMessage('warn', '只有常用列表项才能删除');
        return;
    }
    const query = new URLSearchParams({ path: option.value, prompt: option.dataset.prompt || '' });
    try {
        const data = await readTTSResponse(await fetch('/api/tts/refs?' + query, { method: 'DELETE' }));
        savedRefs = data.refs;
        renderRefList();
    } catch (e) {
        showMessage('error', '删除失败：' + e.message);
    }
}

function selectRefAudio(value) {
    if (!value) return;
    const select = document.getElementById('gptsovits-ref-list');
    const option = select.options[select.selectedIndex];
    document.getElementById('gptsovits-ref').value = value;
    document.getElementById('gptsovits-prompt').value = option.dataset.prompt || '';
    saveTTSSettings();
}

function loadTTSSettings() {
    try {
        Settings.load();
    } catch (e) {
        showMessage('warn', '朗读设置加载失败，请刷新页面重试');
    }
}

function getTTSParams() {
    return Settings.getParams();
}

// 初始化 TTS 设置
loadTTSSettings();
syncReaderChrome();
document.getElementById('tts-engine').addEventListener('change', syncReaderChrome);
document.getElementById('voice-dialog').addEventListener('close', closeMimoPreview);
updatePreloadLimitsUI();
if (!SERVER_TTS_CONFIG.lan) {
    renderRefList();
    loadRefAudioDirFromConfig();
}
const initialProgress = maybeRestoreProgress();

function updateTTSStatus(msg) {
    const status = document.getElementById('tts-status');
    status.textContent = status.title = msg;
    if (document.getElementById('voice-dialog').open) {
        document.getElementById('settings-status').textContent = msg;
    }
}

function handleTTSError(error, index) {
    let raw = '';
    if (error && error.message) {
        raw = String(error.message);
    } else if (typeof error === 'string') {
        raw = error;
    } else if (error != null) {
        raw = String(error);
    }
    if (raw === 'ABORTED') {
        updateTTSStatus('已取消当前朗读请求');
        return;
    }
    let code = null;
    let msg = raw;
    const sep = raw.indexOf(':');
    if (sep > 0 && sep < 64) {
        code = raw.slice(0, sep);
        msg = raw.slice(sep + 1);
    }
    let userMsg = '';
    if (code === 'LAN_PAIRING_EXPIRED') {
        userMsg = '配对已过期，请重新配对';
    } else if (code === 'TTS_DECODE_ERROR') {
        userMsg = '音频无法播放，请重试此段或更换朗读引擎';
    } else if (/Failed to fetch|NetworkError|Load failed/i.test(raw)) {
        userMsg = '连接中断，请检查网络后重试';
    } else if (code === 'GPTSOVITS_TIMEOUT' || code === 'TTS_TIMEOUT' || code === 'INDEXTTS_TIMEOUT') {
        userMsg = '朗读服务超时，请尝试缩短文本或稍后重试';
    } else if (code === 'GPTSOVITS_CONNECT_ERROR' || code === 'INDEXTTS_CONNECT_ERROR') {
        userMsg = '朗读服务连接失败，请检查 TTS 服务地址与网络连通性';
    } else if (code === 'TTS_STREAM_INTERRUPTED') {
        userMsg = '音频传输中断，已停止朗读。可从本段重新开始。';
    } else if (code === 'INDEXTTS_HTTP_ERROR') {
        userMsg = 'IndexTTS2 请求失败：' + (msg || raw || '未知错误');
    } else if (code === 'INDEXTTS_UNKNOWN_ERROR') {
        userMsg = 'IndexTTS2 未知错误：' + (msg || raw || '未知错误');
    } else if (code?.startsWith('MIMO_')) {
        userMsg = msg || 'MiMo 朗读失败，请检查电脑端配置';
    } else {
        userMsg = '朗读服务错误：' + (msg || raw || '未知错误');
    }
    if (typeof index === 'number' && index >= 0) {
        updateTTSStatus(userMsg + '（段落 ' + (index + 1) + '）');
    } else {
        updateTTSStatus(userMsg);
    }
    try {
        showMessage('error', userMsg);
    } catch (e) {}
}

function updateTTSProgress() {
    window.Listening?.syncControls();
    const progress = ttsParagraphs.length > 0
        ? (ttsCurrentIndex / ttsParagraphs.length) * 100
        : 0;
    document.getElementById('tts-progress-bar').style.width = progress + '%';
}

function updatePreloadLimitsUI() {
    try {
        if (window.TTS && typeof window.TTS.getPreloadLimits === 'function') {
            const lim = window.TTS.getPreloadLimits();
            document.getElementById('tts-preload-max-items').value = lim.maxItems;
            document.getElementById('tts-preload-max-mb').value = lim.maxTotalMB;
        }
    } catch {}
}

async function applyPreloadLimits() {
    try {
        const field = id => Number(document.getElementById(id).value.trim() || NaN);
        const maxItems = field('tts-preload-max-items');
        const maxTotalMB = field('tts-preload-max-mb');
        if (![maxItems, maxTotalMB].every(n => Number.isSafeInteger(n) && n >= 0)) {
            return updateTTSStatus('缓存条数和容量必须是非负整数');
        }
        if ((!maxItems || !maxTotalMB) && !await Dialogs.confirm({
            title: '将缓存上限设为 0？',
            message: '应用后会清空当前浏览器中的预加载缓存。',
            action: '清空并应用', danger: true,
        })) return;
        const saved = window.TTS.setPreloadLimits({ maxItems, maxTotalMB });
        if (saved === false) return updateTTSStatus('缓存上限无效');
        const ok = await window.TTS.enforceLimits();
        refreshOpenPreloadPanel();
        if (!ok) return updateTTSStatus('本地缓存清理失败，内存缓存已限制');
        updateTTSStatus(saved ? '本地缓存上限已应用' : '缓存上限仅本页生效，浏览器保存失败');
    } catch { updateTTSStatus('应用本地缓存上限失败'); }
}

async function showLocalPreloadStats() {
    try {
        if (window.TTS && typeof window.TTS.getPreloadStats === 'function') {
            const s = await window.TTS.getPreloadStats();
            updateTTSStatus('本地缓存: ' + s.count + ' 条, ' + s.totalMB + ' MB');
        }
    } catch { updateTTSStatus('读取本地缓存统计失败'); }
}

async function clearLocalPreloadCache() {
    if (!await Dialogs.confirm({
        title: '清空本地缓存？', message: '当前浏览器里所有书籍的预加载音频都将被删除。',
        action: '清空缓存', danger: true,
    })) return;
    const ok = await window.TTS.clearIDBPreload();
    updateTTSStatus(ok ? '本地缓存已清除' : '本地缓存清除失败');
    refreshOpenPreloadPanel();
}

function getSelectedPreloadFilter() {
    const val = (document.getElementById('tts-preload-filter').value || 'all');
    const book = window.BOOK_ID || '';
    const engine = document.getElementById('tts-engine')?.value || '';
    if (val === 'book') return { book };
    if (val === 'engine') return { engine };
    if (val === 'book_engine') return { book, engine };
    return {};
}

async function showFilteredPreloadStats() {
    try {
        const filter = getSelectedPreloadFilter();
        if (window.TTS && typeof window.TTS.getPreloadStats === 'function') {
            const s = await window.TTS.getPreloadStats(filter);
            updateTTSStatus('过滤统计: ' + s.count + ' 条, ' + s.totalMB + ' MB');
        }
    } catch { updateTTSStatus('读取本地缓存统计失败'); }
}

async function clearFilteredPreloadCache() {
    const filter = getSelectedPreloadFilter();
    const scope = document.getElementById('tts-preload-filter').selectedOptions[0].textContent;
    if (!await Dialogs.confirm({
        title: '清除所选范围的缓存？',
        message: '将删除「' + scope + '」范围内的本地预加载音频。',
        action: '清除缓存', danger: true,
    })) return;
    const ok = await window.TTS.clearIDBPreload(filter);
    updateTTSStatus(ok ? '过滤范围缓存已清除' : '过滤范围缓存清除失败');
    refreshOpenPreloadPanel();
}

function refreshOpenPreloadPanel() {
    if (document.getElementById('preload-detail')?.style.display === 'block') openPreloadDetailPanel();
}

document.getElementById('tts-preload-filter').addEventListener('change', refreshOpenPreloadPanel);

let preloadDetailRevision = 0;
async function openPreloadDetailPanel() {
    const panel = document.getElementById('preload-detail');
    if (!panel) return;
    const revision = ++preloadDetailRevision;
    panel.style.display = 'block';
    panel.innerHTML = '加载中...';
    const filter = getSelectedPreloadFilter();
    try {
        if (window.TTS && typeof window.TTS.listPreloadEntries === 'function') {
            const list = await window.TTS.listPreloadEntries(filter);
            if (revision === preloadDetailRevision) renderPreloadDetail(list || []);
        } else {
            panel.innerHTML = '当前环境未提供缓存明细接口';
        }
    } catch (e) {
        if (revision === preloadDetailRevision) panel.innerHTML = '加载失败';
    }
}

function renderPreloadDetail(list) {
    const panel = document.getElementById('preload-detail');
    if (!panel) return;
    panel.textContent = list.length ? '' : '无数据';
    for (const item of list) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;align-items:center;margin:4px 0';
        const label = document.createElement('span');
        label.style.cssText = 'flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis';
        label.textContent = [item.book, item.engine, (item.size / 1024).toFixed(1) + ' KB',
            new Date(item.updatedAt).toLocaleString()].join(' · ');
        label.title = label.textContent;
        const button = document.createElement('button');
        button.textContent = '删除';
        button.addEventListener('click', async () => {
            const ok = await window.TTS.deletePreloadEntry(item.key);
            if (!ok) return updateTTSStatus('缓存删除失败');
            refreshOpenPreloadPanel();
            showFilteredPreloadStats();
        });
        row.append(label, button);
        panel.appendChild(row);
    }
}

// === 完全异步的 TTS 队列 + Worker 系统 ===
// 三个独立的异步任务：
// 1. Fetch Worker: 负责发送文本请求到TTS服务器
// 2. 接收处理: 将返回的音频放入播放队列
// 3. Playback Worker: 负责从播放队列中取出音频并按顺序播放

const TTS_MAX_RETRY = 3;  // 最大重试次数

// 音频队列状态
let ttsReadyQueue = {};      // 已就绪的音频 {index: Blob}
let ttsFetchQueue = [];      // 待发送队列 (索引数组)
let ttsRetryCount = {};      // 重试计数 {index: count}
let ttsFetchWorkerRunning = false;  // Fetch Worker 是否在运行
let ttsPlaybackWorkerRunning = false; // Playback Worker 是否在运行
let ttsNextPlayIndex = 0;    // 下一个要播放的索引

async function persistPreloadCount(count) {
    if (SERVER_TTS_CONFIG.lan) return;
    try {
        const response = await fetch('/api/tts/preload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            keepalive: true,
            body: JSON.stringify({ count })
        });
        if (!response.ok || !(await response.json()).success) throw new Error('同步失败');
    } catch (e) {
        if (count === TTS_PRELOAD_COUNT) showMessage('warn', '预加载段数已在本页生效，未能同步到服务器');
    }
}

let preloadSync = Promise.resolve();
function updateMimoConcurrency() {
    const field = document.getElementById('mimo-concurrency');
    const count = Number(field.value);
    if (Number.isInteger(count) && count >= 1 && count <= 4) {
        MIMO_CONCURRENCY = count;
        saveTTSSettings();
    } else {
        field.value = String(MIMO_CONCURRENCY);
    }
}

let lastPreloadLimit = 1;
function togglePreloadLimit() {
    if (TTS_PRELOAD_COUNT >= 0) lastPreloadLimit = TTS_PRELOAD_COUNT;
    document.getElementById('tts-preload-count').value =
        document.getElementById('tts-preload-limited').checked ? String(lastPreloadLimit) : '-1';
    return updatePreloadCount();
}

function updatePreloadCount() {
    const field = document.getElementById('tts-preload-count');
    const count = Number(field.value);
    if (!field.value || !Number.isSafeInteger(count) || count < -1) {
        field.value = TTS_PRELOAD_COUNT;
        showMessage('warn', '预加载段数必须为 -1 或非负整数');
        return;
    }
    TTS_PRELOAD_COUNT = count;
    if (ttsIsPlaying) {
        enqueueMoreFetches();
        if (count === 0) stopNextChapterPreload();
    }
    saveTTSSettings();
    // 仅在用户修改段数时写入默认值；连续修改按输入顺序提交。
    preloadSync = preloadSync.then(() => persistPreloadCount(count));
    return preloadSync;
}

// 内存中的缓存状态（避免重复请求服务器）
const knownMissingKeys = new Set();    // 已知不存在的缓存

// 从服务端缓存获取音频
async function getCachedAudio(cacheKey) {
    if (!ttsIsPlaying || knownMissingKeys.has(cacheKey)) return null;
    try {
        const response = await fetch('/api/tts/cache?cache_key=' + encodeURIComponent(cacheKey), {
            signal: playbackController.signal
        });

        if (response.ok && response.status === 200) {
            return await response.blob();
        } else if (response.status === 204 || response.status === 404) {
            knownMissingKeys.add(cacheKey);
        }
    } catch (e) {
        if (e.name !== 'AbortError') console.log('[TTS Cache] 读取缓存失败:', e.message);
    }
    return null;
}

// Blob 转 Base64 (使用 FileReader 避免大文件导致堆栈溢出)
function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
            if (reader.result) {
                // reader.result 是 "data:audio/wav;base64,....."
                // 我们只需要 base64 部分
                const base64 = reader.result.split(',')[1];
                resolve(base64);
            } else {
                reject(new Error('Blob conversion failed'));
            }
        };
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });
}

// 保存音频到服务端缓存
async function cacheAudio(index, blob, cacheKey) {
    try {
        const { signal } = playbackController;
        const base64 = await blobToBase64(blob);
        if (!ttsIsPlaying || signal.aborted) return;

        const response = await fetch('/api/tts/cache', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cache_key: cacheKey, audio_data: base64 }),
            signal
        });

        if (!response.ok) throw new Error('HTTP ' + response.status);
        // 超过单条容量时服务端仍返回成功，但未写入音频。
        if ((await response.json()).cached === false) return;
        knownMissingKeys.delete(cacheKey);
        console.log('[TTS Cache] 已保存缓存 idx=', index);
    } catch (e) {
        if (e.name === 'AbortError') return;
        console.log('[TTS Cache] 保存缓存失败:', e.message);
    }
}

// PCM 转 WAV
function pcmToWav(pcmData, sampleRate, numChannels, bitsPerSample) {
    const bytesPerSample = bitsPerSample / 8;
    const blockAlign = numChannels * bytesPerSample;
    const byteRate = sampleRate * blockAlign;
    const dataSize = pcmData.byteLength;
    const headerSize = 44;
    const totalSize = headerSize + dataSize;

    const buffer = new ArrayBuffer(totalSize);
    const view = new DataView(buffer);

    // RIFF header
    writeString(view, 0, 'RIFF');
    view.setUint32(4, totalSize - 8, true);
    writeString(view, 8, 'WAVE');

    // fmt chunk
    writeString(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);

    // data chunk
    writeString(view, 36, 'data');
    view.setUint32(40, dataSize, true);

    // PCM data
    new Uint8Array(buffer, 44).set(new Uint8Array(pcmData));

    return new Blob([buffer], { type: 'audio/wav' });
}

function writeString(view, offset, string) {
    for (let i = 0; i < string.length; i++) {
        view.setUint8(offset + i, string.charCodeAt(i));
    }
}

// === Fetch Worker: 独立的音频获取任务 ===

// 检查数据是否以WAV头开始 (RIFF....WAVE)
function hasWavHeader(arrayBuffer) {
    if (arrayBuffer.byteLength < 12) return false;
    const view = new DataView(arrayBuffer);
    const riff = view.getUint32(0, false);
    const wave = view.getUint32(8, false);
    return riff === 0x52494646 && wave === 0x57415645;
}

// 从WAV头中提取采样率
function getSampleRateFromWav(arrayBuffer) {
    if (arrayBuffer.byteLength < 28) return 32000;
    const view = new DataView(arrayBuffer);
    return view.getUint32(24, true);
}

// === 全局流式播放系统：边收边播 ===
// 核心思想：一个全局播放队列 + 一个独立播放进程
// 任何时候接收到音频片段，都直接加入队列
// 播放进程持续从队列中取出并依次播放

let globalAudioContext = null;
const TTS_STREAM_QUEUE_MAX = 50;
const TTS_DECODE_QUEUE_MAX = 2;
let globalPlayQueue = [];           // 全局播放队列 [{data: Uint8Array, sampleRate: number, index: number}]
let globalPlayerRunning = false;    // 全局播放器是否运行中
let globalNextPlayTime = 0;         // 下一个chunk的播放时间
let globalDefaultSampleRate = 32000; // 默认采样率
let globalChunkCount = 0;           // 已播放的chunk计数
let globalCurrentPlayingIndex = -1; // 当前正在播放的段落索引
let scheduledSegments = [];
let segmentMonitorRunning = false;

function syncPlayingSegment() {
    const ctx = globalAudioContext;
    if (!ttsIsPlaying || ttsIsPaused || !ctx || ctx.state === 'suspended') return;
    // 音频按时间顺序调度，只保留还没开始的片段。极短段落可能在两次轮询之间播完。
    const now = ctx.currentTime || 0;
    let segment;
    while (scheduledSegments.length && scheduledSegments[0].startAt <= now) {
        segment = scheduledSegments.shift();
    }
    if (!segment || segment.index === globalCurrentPlayingIndex || segment.index < 0) return;
    globalCurrentPlayingIndex = ttsCurrentIndex = segment.index;
    updateTTSProgress();
    const para = ttsParagraphs[segment.index];
    if (para) {
        updateTTSStatus('正在朗读: ' + para.text.substring(0, 30) + '...');
        highlightParagraph(segment.index, 'smooth');
    }
    saveProgressToServer(CHAPTER_INDEX, segment.index);
}

async function startSegmentMonitor() {
    if (segmentMonitorRunning) return;
    segmentMonitorRunning = true;
    try {
        while (ttsIsPlaying && globalAudioContext) {
            syncPlayingSegment();
            await new Promise(r => setTimeout(r, 80));
        }
    } finally {
        segmentMonitorRunning = false;
    }
}

function getGlobalAudioContext() {
    if (!globalAudioContext) {
        globalAudioContext = new (window.AudioContext || window.webkitAudioContext)();
        console.log('[Global AudioContext] 创建新的AudioContext');
    }
    return globalAudioContext;
}

// 将PCM数据加入全局播放队列
function enqueueAudioChunk(pcmData, sampleRate = 32000, paragraphIndex = -1) {
    if (!ttsIsPlaying) {
        console.log('[Global Queue] 已停止，忽略入队');
        return;
    }

    globalPlayQueue.push({
        type: 'pcm',
        data: pcmData,
        sampleRate: sampleRate,
        index: paragraphIndex
    });
    const queueLen = globalPlayQueue.length;
    console.log('[Global Queue] 入队 chunk size=', pcmData.byteLength, 'rate=', sampleRate, 'idx=', paragraphIndex, 'queueLen=', queueLen);

    // 如果播放器没在运行，立即启动它
    if (!globalPlayerRunning && ttsIsPlaying) {
        console.log('[Global Queue] 播放器未运行，立即启动...');
        startGlobalPlayer();
    }
}

function enqueueFloatChunk(floatData, sampleRate = 32000, paragraphIndex = -1) {
    if (!ttsIsPlaying) return;
    globalPlayQueue.push({
        type: 'float',
        data: floatData,
        sampleRate: sampleRate,
        index: paragraphIndex
    });
    if (!globalPlayerRunning && ttsIsPlaying) {
        startGlobalPlayer();
    }
}

// 将AudioBuffer加入全局播放队列
function enqueueAudioBuffer(audioBuffer, paragraphIndex = -1) {
    if (!ttsIsPlaying) return;

    globalPlayQueue.push({
        type: 'buffer',
        data: audioBuffer,
        index: paragraphIndex
    });

    if (!globalPlayerRunning && ttsIsPlaying) {
        startGlobalPlayer();
    }
}

// 全局播放器：独立进程，持续从队列中取出并播放
function mimoSpeed() {
    if (document.getElementById('tts-engine').value !== 'mimo') return 1;
    const value = Number(document.getElementById('mimo-speed')?.value);
    return value >= 0.75 && value <= 2 ? value : 1;
}

async function startGlobalPlayer() {
    if (globalPlayerRunning || ttsIsPaused) {
        console.log('[Global Player] 已在运行中');
        return;
    }
    globalPlayerRunning = true;
    globalChunkCount = 0;

    let ctx;
    try {
        ctx = getGlobalAudioContext();
        if (ctx.state === 'suspended') {
            await ctx.resume();
            if (globalAudioContext !== ctx || !ttsIsPlaying) return;
        }
    } catch {
        if (ttsIsPlaying && (!ctx || globalAudioContext === ctx)) {
            stopForFailure(new Error('TTS_DECODE_ERROR:播放失败'), globalPlayQueue[0]?.index ?? ttsCurrentIndex);
        }
        return;
    }

    globalNextPlayTime = ctx.currentTime;
    console.log('[Global Player] 启动，currentTime=', ctx.currentTime.toFixed(3));

    while (globalPlayerRunning && ttsIsPlaying && globalAudioContext === ctx) {
        if (ttsIsPaused) {
            await waitForPlaybackResume();
            continue;
        }
        // 从队列取出数据
        const item = globalPlayQueue.shift();

        if (!item) {
            // 队列空了，短暂等待新数据（20ms更快响应）
            await new Promise(r => setTimeout(r, 20));
            continue;
        }

        // 将PCM数据转为AudioBuffer并播放
        try {
            const paragraphIndex = item.index;

            let audioBuffer;

            if (item.type === 'buffer') {
                // 直接使用预解码的 AudioBuffer
                audioBuffer = item.data;
            } else if (item.type === 'float') {
                const floatData = item.data;
                const sampleRate = item.sampleRate;
                audioBuffer = ctx.createBuffer(1, floatData.length, sampleRate);
                audioBuffer.getChannelData(0).set(floatData);
            } else {
                // PCM 转换
                const chunk = item.data;
                const sampleRate = item.sampleRate;

                // PCM 16-bit signed little-endian 转为 Float32
                const pcmData = new Int16Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 2);
                const floatData = new Float32Array(pcmData.length);
                for (let i = 0; i < pcmData.length; i++) {
                    floatData[i] = pcmData[i] / 32768.0;
                }

                // 创建AudioBuffer
                audioBuffer = ctx.createBuffer(1, floatData.length, sampleRate);
                audioBuffer.getChannelData(0).set(floatData);
            }

            // 创建并播放source
            const source = ctx.createBufferSource();
            source.buffer = audioBuffer;
            source.connect(ctx.destination);

            // 确保连续播放，避免断续
            const now = ctx.currentTime;
            if (globalNextPlayTime < now) {
                // 如果预定时间已过，从现在开始（可能有轻微断续）
                console.log('[Global Player] 时间落后，重置 now=', now.toFixed(3), 'was=', globalNextPlayTime.toFixed(3));
                globalNextPlayTime = now;
            }

            const startAt = globalNextPlayTime;
            const speed = mimoSpeed();
            if (speed !== 1) source.playbackRate.value = speed;
            source.start(startAt);
            globalChunkCount++;

            const dur = audioBuffer.duration / speed;
            console.log('[Global Player] 播放 #' + globalChunkCount + ' dur=' + dur.toFixed(3) + 's startAt=' + startAt.toFixed(3) + ' queueLeft=' + globalPlayQueue.length);
            globalNextPlayTime += dur;
            scheduledSegments.push({ index: paragraphIndex, startAt });
            if (!segmentMonitorRunning) startSegmentMonitor();
            else if (startAt <= now) syncPlayingSegment();

            const horizonLimit = 1.0;
            while (globalPlayerRunning && ttsIsPlaying && globalAudioContext === ctx) {
                const now2 = globalAudioContext.currentTime || 0;
                const horizon = globalNextPlayTime - now2;
                if (horizon < horizonLimit) break;
                const waitMs = Math.max(20, Math.min(120, (horizon - horizonLimit) * 1000));
                await new Promise(r => setTimeout(r, waitMs));
            }

        } catch (e) {
            console.error('[Global Player] 播放chunk失败:', e.message, e);
            if (ttsIsPlaying && globalAudioContext === ctx) {
                stopForFailure(new Error('TTS_DECODE_ERROR:播放失败'), item.index);
            }
            return;
        }
    }

    if (globalAudioContext !== ctx) return;
    globalPlayerRunning = false;
    globalCurrentPlayingIndex = -1;
    console.log('[Global Player] 停止，共播放', globalChunkCount, '个chunk');
}

let ttsFetchWorkerPromise = null;
let ttsPlaybackWorkerPromise = null;

// 停止全局播放器
async function stopGlobalPlayer() {
    console.log('[Global Player] 请求停止，当前队列长度=', globalPlayQueue.length);
    globalPlayerRunning = false;

    // 等待播放循环结束（如果正在运行）
    // 由于 globalPlayer 是基于 while(globalPlayerRunning) 的，设置 false 后它会在当前循环结束后退出
    // 但为了安全，我们可以简单等待一小会儿，或者如果它也是个 Promise，我们可以 await 它
    // 这里我们主要关注清理 AudioContext

    globalPlayQueue = [];
    globalNextPlayTime = 0;
    globalChunkCount = 0;
    globalCurrentPlayingIndex = -1;
    scheduledSegments = [];

    // 关闭AudioContext以停止所有正在播放的音频
    if (globalAudioContext) {
        // 手动跳段时需在同一次触摸内创建新上下文，异步关闭只处理旧的。
        const previous = globalAudioContext;
        globalAudioContext = null;
        try {
            await previous.close();
            console.log('[Global AudioContext] 已关闭');
        } catch (e) {
            console.log('[Global AudioContext] 关闭失败:', e.message);
        }
    }
}

// 流式接收并实时播放：接收到chunk立即加入队列
async function streamReceiveAndPlay(response, index) {
    const reader = response.body.getReader();
    let isFirstChunk = true;
    let sampleRate = globalDefaultSampleRate;
    let allChunks = [];
    let totalLength = 0;
    let hasWavHeaderFlag = false;
    let chunkCount = 0;

    console.log('[Stream] 开始接收 idx=', index, '段落:', ttsParagraphs[index]?.text?.substring(0, 30) + '...');

    // 更新UI显示当前正在接收的段落
    const para = ttsParagraphs[index];

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                console.log('[Stream] 读取完成 idx=', index, '共', chunkCount, '个chunk');
                break;
            }
            if (!ttsIsPlaying) {
                console.log('[Stream] 播放已停止，取消接收 idx=', index);
                reader.cancel();
                break;
            }

            chunkCount++;

            // 保存用于最后生成blob
            allChunks.push(value);
            totalLength += value.length;

            // 第一个chunk检查WAV头
            if (isFirstChunk) {
                const tempBuffer = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
                if (hasWavHeader(tempBuffer)) {
                    hasWavHeaderFlag = true;
                    sampleRate = getSampleRateFromWav(tempBuffer);
                    console.log('[Stream] 检测到WAV头, 采样率=', sampleRate);
                    // WAV头后面的数据是PCM，跳过44字节头
                    if (value.length > 44) {
                        const pcmData = value.slice(44);
                        enqueueAudioChunk(pcmData, sampleRate, index);
                        console.log('[Stream] #' + chunkCount + ' 入队(跳过头) size=', pcmData.length, 'total=', totalLength);
                    }
                } else {
                    enqueueAudioChunk(value, sampleRate, index);
                    console.log('[Stream] #' + chunkCount + ' 入队 size=', value.length, 'total=', totalLength);
                }
                isFirstChunk = false;
            } else {
                // 后续chunks都是PCM数据，直接入队
                enqueueAudioChunk(value, sampleRate, index);
                console.log('[Stream] #' + chunkCount + ' 入队 size=', value.length, 'total=', totalLength);
            }

            // 更新接收状态
            if (!globalPlayerRunning && ttsNextPlayIndex === index) {
                updateTTSStatus('正在接收: ' + para.text.substring(0, 20) + '... (' + (totalLength / 1024).toFixed(0) + 'KB)');
            }
        }

        console.log('[Stream] 接收完成 idx=', index, 'total=', totalLength);

        // 合并所有chunks生成完整blob（用于缓存）
        const result = new Uint8Array(totalLength);
        let offset = 0;
        for (const chunk of allChunks) {
            result.set(chunk, offset);
            offset += chunk.length;
        }

        let blob;
        if (hasWavHeaderFlag) {
            blob = new Blob([result], { type: 'audio/wav' });
        } else {
            blob = pcmToWav(result.buffer, sampleRate, 1, 16);
        }

        return blob;

    } catch (e) {
        console.error('[Stream] 接收错误:', e);
        throw e;
    }
}

// 兼容旧接口
async function streamPlayAudio(response, index) {
    return await streamReceiveAndPlay(response, index);
}

// 非流式收集（用于预加载下一章等场景，不播放）
async function collectStreamData(response) {
    const reader = response.body.getReader();
    const chunks = [];
    let totalLength = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            totalLength += value.length;
        }

        const result = new Uint8Array(totalLength);
        let offset = 0;
        for (const chunk of chunks) {
            result.set(chunk, offset);
            offset += chunk.length;
        }

        if (hasWavHeader(result.buffer)) {
            return new Blob([result], { type: 'audio/wav' });
        } else {
            return pcmToWav(result.buffer, 32000, 1, 16);
        }
    } catch (e) {
        console.error('[Stream] 收集数据错误:', e);
        throw e;
    }
}

// 同一次朗读的进度、缓存和下一章请求共用一个取消信号，包含响应正文读取。
let playbackController = new AbortController();

async function waitForPlaybackResume() {
    const { signal } = playbackController;
    while (ttsIsPlaying && ttsIsPaused && !signal.aborted) {
        await retryDelay(50, signal);
    }
    return ttsIsPlaying && !signal.aborted;
}

const audioSources = new WeakMap();
const activeFetches = new Set();
let repairingMimoCache = false;

function saveValidatedAudio(index, blob, { key, params }) {
    if (key) return cacheAudio(index, blob, key);
    if (params.startsWith('engine=mimo&')) {
        // 流式标记只对这一次播放有效。内存缓存也必须能再次解码、发声。
        const clip = blob._streamPlayed ? blob.slice(0, blob.size, blob.type) : blob;
        return window.TTS.setPreloadBlobByText(ttsParagraphs[index].text, clip, params);
    }
}

async function fetchAudioForIndex(index, preload = false) {
    if (index >= ttsParagraphs.length) return null;

    const para = ttsParagraphs[index];
    console.log('[TTS Fetch] 开始获取 idx=', index);

    const params = getTTSParams();
    // 配对设备只使用浏览器本地预加载，不查询或写入电脑缓存。
    const key = window.Reader?.serverTtsConfig?.lan ? null : await window.TTS.audioCacheKey(para.text, params);
    let cached = key && await getCachedAudio(key);
    if (!ttsIsPlaying) throw new Error('ABORTED');
    if (!cached) cached = await window.TTS.getPreloadBlobByText(para.text, params);
    if (cached) {
        audioSources.set(cached, { key, params, cached: true });
        return cached;
    }
    if (!await waitForPlaybackResume()) throw new Error('ABORTED');
    const blob = await window.TTS.fetchAudioViaWorker(index, { ttsParams: params, preload });
    // 超前段可能很久以后才播放。先校验并保存完整音频，不把解码后的数据留在播放队列中。
    if (blob && ttsIsPlaying) {
        if (blob._streamPlayed) void saveValidatedAudio(index, blob, { key, params });
        else if (preload) {
            try {
                await getGlobalAudioContext().decodeAudioData(await blob.arrayBuffer());
            } catch {
                throw new Error('TTS_DECODE_ERROR:解码失败');
            }
            if (ttsIsPlaying) await saveValidatedAudio(index, blob, { key, params });
        } else audioSources.set(blob, { key, params, cached: false });
    }
    return blob;
}

async function playBufferedAudio(blob, index) {
    const source = audioSources.get(blob);
    try {
        await playAudioBlob(source?.repaired || blob, index);
        if (source && !source.cached && ttsIsPlaying) await saveValidatedAudio(index, blob, source);
    } catch (e) {
        if (!ttsIsPlaying) return;
        if (!source?.cached || source.repaired) throw new Error('TTS_DECODE_ERROR:解码失败');
        // 只对缓存命中做一次绕过缓存的重取，使用当时的音色和语速。
        const { key, params } = source;
        if (key) knownMissingKeys.add(key);
        await window.TTS.discardPreloadByText(ttsParagraphs[index].text, params);
        let fresh;
        repairingMimoCache = params.startsWith('engine=mimo&');
        try {
            // 损坏缓存的补取也占用一路，优先于新的预合成。
            while (repairingMimoCache && ttsIsPlaying && activeFetches.size >= MIMO_CONCURRENCY) {
                await Promise.race(activeFetches);
            }
            if (!await waitForPlaybackResume()) return;
            fresh = await window.TTS.fetchAudioViaWorker(index, { ttsParams: params });
        } finally {
            repairingMimoCache = false;
        }
        if (!ttsIsPlaying) return;
        if (!fresh?._streamPlayed) {
            try { await playAudioBlob(fresh, index); }
            catch { throw new Error('TTS_DECODE_ERROR:解码失败'); }
        }
        // 已排队的相邻重复段共用此缓存来源，修复一次即可。
        source.repaired = fresh._streamPlayed ? fresh.slice(0, fresh.size, fresh.type) : fresh;
        if (ttsIsPlaying) await saveValidatedAudio(index, fresh, source);
    }
}

// 取消所有正在进行的请求
function abortAllFetches() {
    playbackController.abort();
    try { window.TTS && window.TTS.abortFetchWorker && window.TTS.abortFetchWorker(); } catch (e) {}
}

function queuePlaybackResult(index, result) {
    ttsReadyQueue[index] = result;
    if (!ttsPlaybackWorkerRunning) {
        ttsPlaybackWorkerPromise = startPlaybackWorker();
    }
}

// 同一段的重试保留原来的并发名额。后面的段落失败时，较早的段落仍需完成。
async function fetchQueuedAudio(index, engine, preload) {
    while (ttsIsPlaying) {
        try {
            const blob = await fetchAudioForIndex(index, preload);
            if (!ttsIsPlaying) return;
            if (!blob) throw new Error('TTS_DECODE_ERROR:未收到音频');
            queuePlaybackResult(index, blob);
            checkStartNextChapterPreload();
            return blob;
        } catch (e) {
            if (!ttsIsPlaying || e.message === 'ABORTED') return;
            const retries = (ttsRetryCount[index] || 0) + 1;
            ttsRetryCount[index] = retries;
            const permanent = /^(GPTSOVITS_(REFERENCE_ERROR|CONFIG_ERROR|MODEL_ERROR|BAD_AUDIO)|TTS_STREAM_INTERRUPTED|TTS_DECODE_ERROR):/.test(e.message)
                || (engine === 'mimo' && (retries > 1 || ttsParagraphs[index].text.length > 500
                    || !/^MIMO_(CONNECT|SERVICE)_ERROR:/.test(e.message)));
            if (permanent || pairingExpired(e) || retries > TTS_MAX_RETRY) {
                fetchFailed = true;
                queuePlaybackResult(index, { failure: e });
                return;
            }
            updateTTSStatus('获取失败，正在重试 (' + retries + '/' + TTS_MAX_RETRY + ')...');
            await retryDelay(1000 * retries, playbackController.signal);
            if (!await waitForPlaybackResume()) return;
        }
    }
}

async function startFetchWorker() {
    if (ttsFetchWorkerRunning) return;
    ttsFetchWorkerRunning = true;
    const engine = document.getElementById('tts-engine').value;
    const mimo = engine === 'mimo';
    let previous;
    try {
        while (ttsIsPlaying && !fetchFailed) {
            if (ttsIsPaused) {
                await waitForPlaybackResume();
                continue;
            }
            const slots = mimo ? MIMO_CONCURRENCY - Number(repairingMimoCache) : 1;
            if (activeFetches.size >= slots) {
                if (activeFetches.size) await Promise.race(activeFetches);
                else await retryDelay(50, playbackController.signal);
                continue;
            }

            const index = ttsFetchQueue[0];
            if (index === undefined) {
                if (!activeFetches.size) checkStartNextChapterPreload();
                await retryDelay(100, playbackController.signal);
                continue;
            }
            // 正数限制以实际发声的位置为准，不能让预解码进度放大预取范围。
            if (mimo && TTS_PRELOAD_COUNT >= 0 && (TTS_PRELOAD_COUNT === 0
                ? index > ttsNextPlayIndex || hasPendingAudio()
                : index > ttsCurrentIndex + TTS_PRELOAD_COUNT)) {
                await retryDelay(50, playbackController.signal);
                continue;
            }
            if (engine === 'gptsovits' && (document.getElementById('gptsovits-streaming')?.checked ?? true)
                && index > ttsNextPlayIndex) {
                if (ttsPlaybackWorkerRunning) await ttsPlaybackWorkerPromise;
                else await retryDelay(50, playbackController.signal);
                continue;
            }
            ttsFetchQueue.shift();
            if (ttsReadyQueue[index]) continue;

            // 只有轮到播放的段落可以直接送入音频流，超前段必须等整段返回再按序入队。
            const preload = mimo && (index > ttsNextPlayIndex || index > ttsCurrentIndex + 1);
            let task;
            if (mimo && previous?.index === index - 1 && ttsParagraphs[index - 1].text === ttsParagraphs[index].text) {
                // 相邻重复段共用在途请求。去掉流式标记，让第二段正常发声。
                task = previous.task.then(blob => {
                    if (!blob || !ttsIsPlaying) return;
                    const copy = audioSources.get(blob)?.cached ? blob : blob.slice(0, blob.size, blob.type);
                    queuePlaybackResult(index, copy);
                    return copy;
                });
            } else {
                task = fetchQueuedAudio(index, engine, preload);
            }
            previous = { index, task };
            activeFetches.add(task);
            task.finally(() => activeFetches.delete(task));
        }
    } finally {
        // 切换音色、跳段或停止时，旧请求全部退出后再复用段号。
        await Promise.allSettled(activeFetches);
        ttsFetchWorkerRunning = false;
    }
}

function hasPendingAudio() {
    return globalPlayQueue.length > 0 || globalNextPlayTime > (globalAudioContext?.currentTime || 0);
}

async function waitForGlobalPlaybackToFinish() {
    while (ttsIsPlaying) {
        if (!ttsIsPaused && !hasPendingAudio()) {
            syncPlayingSegment();
            return;
        }
        const remaining = globalNextPlayTime - (globalAudioContext?.currentTime || 0);
        await retryDelay(Math.min(Math.max(remaining * 1000, 50), 250), playbackController.signal);
    }
}

// === Playback Worker: 独立的音频播放任务 ===
async function startPlaybackWorker() {
    if (ttsPlaybackWorkerRunning) return;
    ttsPlaybackWorkerRunning = true;
    console.log('[TTS Playback Worker] 启动');

    while (ttsPlaybackWorkerRunning && ttsIsPlaying) {
        if (ttsIsPaused) {
            await waitForPlaybackResume();
            continue;
        }
        // 检查是否朗读完成
        if (ttsNextPlayIndex >= ttsParagraphs.length) {
            console.log('[TTS Playback] 章节朗读完成，等待剩余音频播放结束');
            await waitForGlobalPlaybackToFinish();
            ttsPlaybackWorkerRunning = false;
            if (ttsIsPlaying) ttsStop(true);
            return;
        }

        const index = ttsNextPlayIndex;
        const audioData = ttsReadyQueue[index];

        // 下一个结果到达时由 queuePlaybackResult 直接唤醒，避免每段等待轮询。
        if (!audioData) break;

        if (audioData.failure) {
            await waitForGlobalPlaybackToFinish();
            if (ttsIsPlaying) stopForFailure(audioData.failure, index);
            return;
        }

        // 检查是否已经流式播放过
        if (audioData._streamPlayed) {
            console.log('[TTS Playback] 已流式播放 idx=', index);
            // 流式数据已经入队，这里只需进行流控
            // 如果队列太长，等待播放器消耗
            while (ttsIsPlaying && globalPlayQueue.length > TTS_STREAM_QUEUE_MAX) { // 流式chunk多，阈值大一点
                await retryDelay(100, playbackController.signal);
            }
        } else {
            // 播放音频 (Blob)
            try {
                // 限制队列长度，防止预解码过多音频
                while (ttsIsPlaying && globalPlayQueue.length > TTS_DECODE_QUEUE_MAX) {
                    await retryDelay(100, playbackController.signal);
                }

                if (!await waitForPlaybackResume()) break;
                await playBufferedAudio(audioData, index);
                console.log('[TTS Playback] 入队完成 idx=', index);
            } catch (e) {
                fetchFailed = true;
                await waitForGlobalPlaybackToFinish();
                if (ttsIsPlaying) stopForFailure(e, index);
                return;
            }
        }

        if (!ttsIsPlaying) break;
        // 清理已送去播放的音频。进度等这段真正响起来再记。
        delete ttsReadyQueue[index];
        ttsNextPlayIndex++;

        // 关闭预加载时，等当前段落实际播完才请求下一段。
        if (TTS_PRELOAD_COUNT === 0) await waitForGlobalPlaybackToFinish();
        enqueueMoreFetches();
    }

    ttsPlaybackWorkerRunning = false;
    console.log('[TTS Playback Worker] 停止');
}

// 播放单个音频Blob（通过GlobalPlayer）
async function playAudioBlob(blob, index) {
    if (!ttsIsPlaying) return;

    try {
        // 将 Blob 解码为 AudioBuffer
        const arrayBuffer = await blob.arrayBuffer();
        if (!ttsIsPlaying) return;
        const ctx = getGlobalAudioContext();

        // 解码音频数据
        const audioBuffer = await ctx.decodeAudioData(arrayBuffer);

        // 加入全局队列
        enqueueAudioBuffer(audioBuffer, index);

        return;
    } catch (e) {
        console.error('音频解码失败:', e);
        throw e;
    }
}

// 下一章预加载相关
let nextChapterParagraphs = [];  // 下一章的段落
let nextChapterPreloadStarted = false;
let fetchFailed = false;
let nextFetchIndex = 0; // 下一个尚未排队的段落，已取出但未返回的请求也只排一次
let nextPreloadTimer = null;

// 添加更多获取任务到队列
function enqueueMoreFetches() {
    // 计算需要预加载的范围
    const startIdx = ttsNextPlayIndex;
    let endIdx;

    if (TTS_PRELOAD_COUNT < 0) {
        // 不限制，预加载所有当前章节
        endIdx = ttsParagraphs.length;
    } else {
        endIdx = Math.min(startIdx + TTS_PRELOAD_COUNT + 1, ttsParagraphs.length);
    }

    // 播放中缩小预加载范围时仅撤回仍排队的段落，保留已发出的请求。
    while (ttsFetchQueue.length && ttsFetchQueue[ttsFetchQueue.length - 1] >= endIdx) {
        nextFetchIndex = ttsFetchQueue.pop();
    }
    while (nextFetchIndex < endIdx) {
        ttsFetchQueue.push(nextFetchIndex++);
    }
}

// 检查是否应该开始预加载下一章
function checkStartNextChapterPreload() {
    if (document.getElementById('tts-engine').value === 'mimo') return;
    if (!ttsIsPlaying || TTS_PRELOAD_COUNT === 0 || nextChapterPreloadStarted || window.Listening?.chapterOnly()) return;
    if (nextFetchIndex < ttsParagraphs.length || ttsFetchQueue.length > 0) return;
    if (!ttsAutoAdvance || CHAPTER_INDEX >= TOTAL_CHAPTERS - 1) return;
    preloadNextChapter();
}

function stopNextChapterPreload() {
    if (!nextChapterPreloadStarted) return;
    nextChapterPreloadStarted = false;
    nextChapterParagraphs = [];
    if (nextPreloadTimer) clearInterval(nextPreloadTimer);
    nextPreloadTimer = null;
    window.TTS?.stopPreloadQueue?.();
}

// 预加载下一章的段落
async function preloadNextChapter() {
    if (nextChapterPreloadStarted) return;
    nextChapterPreloadStarted = true;
    const target = nextChapterParagraphs;
    const { signal } = playbackController;

    console.log('[TTS] 开始预加载下一章...');
    updateTTSStatus('预加载下一章...');

    try {
        // 只取正文，复用阅读页的段落清洗规则。
        const nextChapterIdx = CHAPTER_INDEX + 1;
        const resp = await fetch(bookReadUrl(nextChapterIdx, { fragment: '1' }), { signal });
        if (!resp.ok) {
            console.log('[TTS] 获取下一章失败');
            return;
        }

        const html = await resp.text();
        if (signal.aborted || !ttsIsPlaying || target !== nextChapterParagraphs) return;

        // 解析HTML提取段落
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');
        const content = doc.getElementById('book-content');

        if (!content) {
            console.log('[TTS] 下一章无内容');
            return;
        }

        // 提取段落文本（复用相同的逻辑）
        const paragraphElements = content.querySelectorAll(TTS_PARAGRAPH_SELECTORS);

        for (const element of paragraphElements) {
            if (TTS_PRELOAD_COUNT >= 0 && nextChapterParagraphs.length >= TTS_PRELOAD_COUNT) break;
            if (shouldSkipElement(element) || element.querySelector(TTS_PARAGRAPH_SELECTORS)) continue;

            let text = extractTextFromElement(element);
            text = cleanTextForTTS(text);

            if (text.length >= 1) {
                nextChapterParagraphs.push({ text: text });
            }
        }

        console.log('[TTS] 下一章有', nextChapterParagraphs.length, '个段落');

        if (nextChapterParagraphs.length > 0) {
            try {
                const texts = nextChapterParagraphs.map(p => p.text);
                window.TTS.startPreloadQueue(texts);
                try { if (nextPreloadTimer) clearInterval(nextPreloadTimer); } catch {}
                nextPreloadTimer = setInterval(() => { try { updateNextPreloadDisplay(); } catch {} }, 1500);
            } catch (e) {}
        }

    } catch (e) {
        if (!signal.aborted) console.error('[TTS] 预加载下一章失败:', e);
    }
}

// 预加载下一章的音频
async function preloadNextChapterAudio() {
    try {
        const texts = nextChapterParagraphs.map(p => p.text);
        window.TTS.startPreloadQueue(texts);
        try { if (nextPreloadTimer) clearInterval(nextPreloadTimer); } catch {}
        nextPreloadTimer = setInterval(() => { try { updateNextPreloadDisplay(); } catch {} }, 1500);
    } catch (e) {}
}

async function updateNextPreloadDisplay() {
    try {
        if (ttsIsPlaying) return;
        const texts = nextChapterParagraphs.map(p => p.text);
        let done = 0;
        for (const t of texts) {
            try {
                const b = await (window.TTS && typeof window.TTS.getPreloadBlobByText === 'function' ? window.TTS.getPreloadBlobByText(t) : null);
                if (b) done++;
            } catch {}
        }
        if (texts.length > 0) updateTTSStatus('下一章预加载: ' + done + '/' + texts.length);
    } catch {}
}

// 检测当前章节是否需要跳过（目录或版权）
function shouldSkipCurrentChapter() {
    const content = document.getElementById('book-content');
    if (!content) return false;

    const headingTexts = [];
    try {
        const heads = Array.from(content.querySelectorAll('h1,h2,h3')).slice(0, 3);
        for (const h of heads) {
            const t = (h.textContent || '').trim().toLowerCase();
            if (t && t.length <= 40) headingTexts.push(t);
        }
    } catch {}

    // 检测目录章节。标题必须就是「目录」这类词，正文里出现不跳过。
    if (ttsSkipToc) {
        const tocKeywords = ['目录', '目錄', 'contents', 'tableofcontents', 'toc'];
        const hasHeading = headingTexts.some(t => tocKeywords.includes(t.replace(/\s+/g, '')));
        let isTocStructure = false;
        try {
            const els = content.querySelectorAll((window.TTS_PARAGRAPH_SELECTORS || 'p, li, a, div'));
            let total = 0, hits = 0;
            const re = /^(第[一二三四五六七八九十百千\d]+[章节卷]|chapter\s*\d+|section\s*\d+|part\s*\d+)/i;
            for (const el of els) {
                const s = (el.textContent || '').trim();
                if (!s) continue;
                total++;
                const sl = s.toLowerCase();
                if (sl.length <= 80 && (re.test(sl) || /\.{2,}/.test(sl))) hits++;
            }
            if (total >= 10 && hits / total >= 0.3) isTocStructure = true;
        } catch {}
        let listRatioHigh = false;
        let numericRunStyle = false;
        try {
            const items = Array.from(content.querySelectorAll('li'));
            const paras = Array.from(content.querySelectorAll('p, li, div'));
            const ratio = items.length / Math.max(1, paras.length);
            if (paras.length >= 10 && ratio >= 0.5) listRatioHigh = true;
            const lines = paras.map(el => (el.textContent || '').trim()).filter(Boolean);
            let run = 0, maxRun = 0;
            const numStart = /^(?:\d{1,3}(?:[\.:、]\d{1,3})*|[ivxlcdm]{1,8}|第[一二三四五六七八九十百千\d]+)(?:[\.)、\s]|$)/i;
            for (const ln of lines) {
                if (ln.length <= 50 && numStart.test(ln)) { run++; maxRun = Math.max(maxRun, run); } else { run = 0; }
            }
            if (lines.length >= 12 && maxRun >= 6) numericRunStyle = true;
        } catch {}
        let linkDensityHigh = false;
        let anchorStyle = false;
        let pageNumberStyle = false;
        let anchorCount = 0;
        try {
            const anchors = content.querySelectorAll('a[href]');
            anchorCount = anchors.length;
            const paragraphs = content.querySelectorAll('p, li, div');
            const linkDensity = anchors.length / Math.max(1, paragraphs.length);
            if (linkDensity >= 0.3) linkDensityHigh = true;
            const anchorTargets = content.querySelectorAll('a[href^="#"]');
            if (anchorCount >= 8 && anchorTargets.length / anchorCount >= 0.5) anchorStyle = true;
            let pnHits = 0, pnTotal = 0;
            for (const el of paragraphs) {
                const tx = (el.textContent || '').trim();
                if (!tx) continue; pnTotal++;
                if(/[\.·\s]{2,}\s*(\d{1,4}|[ivxlcdm]{1,8})$/i.test(tx)) pnHits++;
            }
            if (pnTotal >= 10 && pnHits / pnTotal >= 0.2) pageNumberStyle = true;
        } catch {}
        const manyLinks = linkDensityHigh && anchorStyle && anchorCount >= 8;
        const listOfEntries = listRatioHigh && numericRunStyle;
        const signals = [isTocStructure, listOfEntries, manyLinks, pageNumberStyle].filter(Boolean).length;
        if (hasHeading || pageNumberStyle || signals >= 2) {
            console.log('[TTS] 检测到目录章节，跳过');
            return true;
        }
    }

    // 检测版权章节：短标题命中，或很短的章节里这些词集中出现
    if (ttsSkipCopyright) {
        const copyrightKeywords = ['版权', '版权信息', 'copyright', '出版信息', '图书在版编目', 'isbn'];
        const headingHit = headingTexts.some(t => copyrightKeywords.some(kw => t.includes(kw)));
        let concentrated = false;
        const plain = (content.textContent || '').trim();
        if (plain.length > 0 && plain.length <= 800) {
            const lower = plain.toLowerCase();
            let hits = 0;
            for (const kw of copyrightKeywords) {
                if (lower.includes(kw)) hits++;
            }
            concentrated = hits >= 2;
        }
        if (headingHit || concentrated) {
            console.log('[TTS] 检测到版权章节，跳过');
            return true;
        }
    }

    return false;
}

// === 主控制函数 ===
function retryDelay(ms, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
        const timer = setTimeout(finish, ms);
        signal.addEventListener('abort', finish, { once: true });
        function finish() {
            signal.removeEventListener('abort', finish);
            clearTimeout(timer);
            resolve();
        }
    });
}

function pairingExpired(error) {
    return /^(LAN_PAIRING_EXPIRED:|HTTP 401$)/.test(error.message);
}

function showPlaybackFailure(issue) {
    playbackFailure = issue;
    const bar = document.getElementById('tts-recovery');
    bar.hidden = !issue;
    if (!issue) return;
    const { index, expired } = issue;
    document.getElementById('tts-problem').textContent =
        (expired ? '配对已过期' : '播放中断') + (index === null ? '' : ' · 第 ' + (index + 1) + ' 段');
    document.getElementById('tts-retry').textContent = expired ? '重新配对' :
        (index === null ? '重试' : '重试此段');
    document.getElementById('tts-skip').hidden = expired || index === null;
    document.getElementById('tts-panel').classList.add('visible');
    document.getElementById('btn-tts').setAttribute('aria-expanded', 'true');
}

function stopForFailure(error, index, fromShelf = false) {
    const revision = ++playbackRevision;
    const expired = pairingExpired(error) && !!window.Reader?.serverTtsConfig?.lan;
    // 清理函数会等待播放队列退出，因此不能在队列里等待清理完成。
    ensurePlaybackStopped().then(() => {
        if (revision !== playbackRevision) return;
        if (index !== null) ttsCurrentIndex = index;
        updateTTSProgress();
        showPlaybackFailure({ index, expired, fromShelf });
        handleTTSError(error, index);
    });
}

async function retrySpeech() {
    const issue = playbackFailure;
    if (!issue) return;
    if (!issue.expired) return ttsPlay(true, issue.index);
    const code = await Dialogs.prompt({
        title: '重新连接书库', message: '输入电脑配对页上的 6 位数字，保留当前朗读位置。',
        label: '配对码', action: '连接', digits: 6
    });
    if (!code || issue !== playbackFailure) return;
    const button = document.getElementById('tts-retry');
    button.disabled = true;
    try {
        const response = await fetch('/pair', {
            method: 'POST', body: new URLSearchParams({ code: code.trim() })
        });
        if (issue !== playbackFailure) return;
        if (!response.ok || !response.redirected) {
            return showMessage('warn', '配对未成功，请核对电脑上的配对码，稍后重试');
        }
        showPlaybackFailure({ ...issue, expired: false });
        updateTTSStatus('已重新连接，轻触播放继续朗读');
        document.getElementById('tts-problem').textContent = issue.index === null
            ? '已重新连接' : '已连接 · 第 ' + (issue.index + 1) + ' 段';
        button.textContent = '继续朗读';
    } catch {
        if (issue === playbackFailure) showMessage('warn', '无法连接电脑，请检查共享服务和网络');
    } finally {
        button.disabled = false;
    }
}

function skipFailedParagraph() {
    if (!playbackFailure || playbackFailure.expired || playbackFailure.index === null) return;
    const next = playbackFailure.index + 1;
    if (next >= ttsParagraphs.length) return ttsStop(true);
    return ttsPlay(true, next);
}

function scheduleNextChapter() {
    const revision = playbackRevision;
    setTimeout(() => {
        if (revision !== playbackRevision || !ttsAutoAdvance) return;
        if (window.Listening?.chapterOnly() || window.Listening?.expired()) {
            window.Listening.clear();
            updateTTSStatus('定时已结束，已停止朗读');
            return;
        }
        const params = { autoplay: '1' };
        const deadline = window.Listening?.deadline();
        if (deadline) params.sleep_until = deadline;
        window.location.href = bookReadUrl(CHAPTER_INDEX + 1, params);
    }, 0);
}

function jumpSpokenParagraph(delta) {
    if (!ttsIsPlaying || ttsStopping || playbackFailure) return;
    const target = ttsCurrentIndex + delta;
    if (!ttsParagraphs[target]) return;
    if (!ttsIsPaused) return ttsPlay(true, target);
    // 暂停时只移动选择，点击继续才丢弃旧音频并从目标段落发声。
    pausedSelection = ttsCurrentIndex = target;
    updateTTSProgress();
    highlightParagraph(target, 'locate');
    updateTTSStatus('已暂停，继续时从第 ' + (target + 1) + ' 段朗读');
}

async function ttsPlay(forceRestart = false, manualStartIndex = null, autoAdvance = false) {
    window.stopMimoPreview?.();
    if (document.getElementById('tts-engine').value === 'mimo') {
        const error = window.Settings?.mimoValidation?.();
        if (error) return updateTTSStatus(error);
    }
    if (gptWeightChangePending && document.getElementById('tts-engine').value === 'gptsovits') {
        updateTTSStatus('正在切换模型，请稍后再播放');
        return;
    }
    if (ttsIsPlaying && !ttsIsPaused && !forceRestart) return;
    if (playbackFailure?.expired) return retrySpeech();
    if (ttsIsPaused && !forceRestart && pausedSelection !== null) {
        manualStartIndex = pausedSelection;
        forceRestart = true;
    }
    // 等待浏览器允许播放时，保留续章语义。再次点击应从新章开头播放。
    if (manualStartIndex === null && !forceRestart) {
        manualStartIndex = playbackFailure?.index ?? requestedStart?.index ?? null;
        autoAdvance ||= requestedStart?.autoAdvance ?? false;
    }
    const fromShelf = manualStartIndex === null && !!(playbackFailure?.fromShelf || requestedStart?.fromShelf);
    requestedStart = { index: manualStartIndex, autoAdvance, fromShelf };
    showPlaybackFailure(null);
    const revision = ++playbackRevision;
    // 手动跳段和释放旧音频属于同一次操作。等待期间的停止或新选段优先。
    if (forceRestart && ttsIsPlaying) ensurePlaybackStopped();
    // iOS 要求在点击事件内解锁音频，在等待旧播放器退出或请求进度前调用 resume。
    if ((window.Reader?.serverTtsConfig?.lan || autoAdvance) && !ttsIsPaused) {
        try {
            const ctx = getGlobalAudioContext();
            if (ctx.state !== 'running') {
                updateTTSStatus('请轻触播放，继续朗读');
                await ctx.resume();
            }
        } catch {
            if (revision === playbackRevision) updateTTSStatus('音频启动失败，请再次轻触播放');
            return;
        }
    }
    if (ttsStopping) await ttsStopping;
    if (revision !== playbackRevision) return;
    requestedStart = null;
    console.log('[TTS] play clicked, manualStart=', manualStartIndex, 'preload=', TTS_PRELOAD_COUNT, 'engine=', document.getElementById('tts-engine').value);
    updateTTSStatus('正在准备朗读...');

    // 指定起点或恢复暂停播放时保留用户选择，普通播放仍遵循跳章设置。
    const manualStart = Number.isInteger(manualStartIndex) && manualStartIndex >= 0;
    if (!manualStart && !fromShelf && !ttsIsPaused && shouldSkipCurrentChapter()) {
        if (ttsAutoAdvance && CHAPTER_INDEX < TOTAL_CHAPTERS - 1) {
            updateTTSStatus('跳过当前章节，跳转下一章...');
            scheduleNextChapter();
            return;
        }
    }

    // 初始化段落
    if (ttsParagraphs.length === 0) {
        initTTSParagraphs(false);  // 不在这里预加载
    }

    // 无段落则尝试自动翻页
    if (!fromShelf && ttsParagraphs.length === 0) {
        updateTTSStatus('未找到可朗读的正文段落');
        if (ttsAutoAdvance && CHAPTER_INDEX < TOTAL_CHAPTERS - 1) {
            updateTTSStatus('本章无正文段落，正在跳转下一章...');
            scheduleNextChapter();
        }
        return;
    }

    // 如果有暂停的音频，继续播放（除非 forceRestart）
    if (!forceRestart && ttsIsPaused) {
        console.log('[TTS] 恢复播放');
        try {
            if (globalAudioContext) await globalAudioContext.resume();
        } catch {
            if (revision === playbackRevision) updateTTSStatus('音频启动失败，请再次轻触播放');
            return;
        }
        if (revision !== playbackRevision) return;
        ttsIsPaused = false;

        document.getElementById('tts-play').hidden = true;
        document.getElementById('tts-pause').hidden = false;

        const shownIndex = globalCurrentPlayingIndex >= 0 ? globalCurrentPlayingIndex : ttsCurrentIndex;
        if (ttsParagraphs[shownIndex]) {
            updateTTSStatus('正在朗读: ' + ttsParagraphs[shownIndex].text.substring(0, 30) + '...');
            highlightParagraph(shownIndex, 'center');
        }
        updateTTSProgress();

        // 恢复 workers 和播放器
        if (!ttsFetchWorkerRunning) ttsFetchWorkerPromise = startFetchWorker();
        if (!ttsPlaybackWorkerRunning) ttsPlaybackWorkerPromise = startPlaybackWorker();
        if (!globalPlayerRunning && globalPlayQueue.length) startGlobalPlayer();

        return;
    }

    playbackController.abort();
    playbackController = new AbortController();

    // 确定起始段落
    // 优先级：
    // 1. manualStartIndex (参数传入)
    // 2. window.ttsForceStartIndex (兼容旧逻辑)
    // 3. 服务器保存的进度
    // 4. 默认 0

    let startIndex = autoAdvance ? 0 : -1;

    if (manualStart) {
        startIndex = manualStartIndex;
    } else if (typeof window.ttsForceStartIndex === 'number' && window.ttsForceStartIndex >= 0) {
        startIndex = window.ttsForceStartIndex;
    }

    // 如果没有强制起始段落，则尝试读取保存的进度
    if (startIndex === -1) {
        try {
            const resp = await fetch('/api/progress?' + progressQuery(), { signal: playbackController.signal });
            if (revision !== playbackRevision) return;
            if (resp.status === 401 && window.Reader?.serverTtsConfig?.lan) {
                stopForFailure(new Error('LAN_PAIRING_EXPIRED:配对已过期'), null, fromShelf);
                return;
            }
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            const progress = await resp.json();
            if (revision !== playbackRevision) return;
            if (fromShelf) {
                startIndex = shelfStartIndex(progress);
                if (startIndex === null) return;
            } else if (canResume(progress) && progress.chapter_index === CHAPTER_INDEX && progress.paragraph_index > 0) {
                startIndex = progress.paragraph_index;
                if (startIndex >= ttsParagraphs.length) {
                    updateTTSStatus('保存的段落已不存在，请重新选择朗读起点');
                    return;
                }
                updateTTSStatus('从第 ' + (startIndex + 1) + ' 段继续朗读...');
            }
        } catch (e) {
            if (revision === playbackRevision) stopForFailure(e, null, fromShelf);
            return;
        }
    }

    if (revision !== playbackRevision) return;
    // 默认从头开始
    if (startIndex === -1) {
        startIndex = 0;
    }

    scheduledSegments = [];
    ttsIsPlaying = true;
    ttsIsPaused = false;
    fetchFailed = false;
    ttsCurrentIndex = startIndex;
    updateTTSProgress();
    ttsNextPlayIndex = startIndex;
    ttsFetchQueue = [];
    ttsReadyQueue = {};
    ttsRetryCount = {};
    nextFetchIndex = startIndex;
    nextChapterParagraphs = [];
    try { window.TTS.clearPreloadCache(); } catch {}
    try { if (nextPreloadTimer) clearInterval(nextPreloadTimer); } catch {}
    nextPreloadTimer = null;
    nextChapterPreloadStarted = false;

    document.getElementById('tts-play').hidden = true;
    document.getElementById('tts-pause').hidden = false;

    // 高亮起始段落
    if (startIndex > 0 || manualStart) {
        highlightParagraph(startIndex, manualStart ? 'locate' : 'smooth');
    }

    // 添加初始获取任务
    enqueueMoreFetches();

    // 首个音频或错误返回时再启动播放任务。
    ttsFetchWorkerPromise = startFetchWorker();
}

async function ttsPause() {
    if (!ttsIsPlaying || ttsIsPaused) return;
    const revision = playbackRevision;
    ttsIsPaused = true;
    try {
        if (globalAudioContext) await globalAudioContext.suspend();
        if (revision !== playbackRevision) return;
        console.log('[TTS] AudioContext suspended');
    } catch (e) {
        if (revision === playbackRevision) {
            ttsIsPaused = false;
            if (!globalPlayerRunning && globalPlayQueue.length) startGlobalPlayer();
        }
        console.error('[TTS] Suspend failed:', e);
        return;
    }

    document.getElementById('tts-play').hidden = false;
    document.getElementById('tts-pause').hidden = true;

    const shownIndex = pausedSelection ?? (globalCurrentPlayingIndex >= 0 ? globalCurrentPlayingIndex : ttsCurrentIndex);
    const para = ttsParagraphs[shownIndex];
    if (para) {
        updateTTSStatus('已暂停: ' + para.text.substring(0, 30) + '...');
        highlightParagraph(shownIndex, 'auto');
    } else {
        updateTTSStatus('已暂停');
    }
}

async function releasePlayback() {
    ttsIsPlaying = false;
    ttsIsPaused = false;
    pausedSelection = null;
    window.Listening?.syncControls();
    abortAllFetches();
    try { window.TTS && window.TTS.stopPreloadQueue && window.TTS.stopPreloadQueue(); } catch {}

    // 停止全局流式播放器
    await stopGlobalPlayer();

    // 等待 workers 退出
    if (ttsFetchWorkerPromise) {
        await ttsFetchWorkerPromise;
        ttsFetchWorkerPromise = null;
    }
    if (ttsPlaybackWorkerPromise) {
        await ttsPlaybackWorkerPromise;
    }
    ttsPlaybackWorkerPromise = null;

    ttsFetchWorkerRunning = false;
    ttsPlaybackWorkerRunning = false;

    // 清理队列和状态
    ttsCurrentIndex = 0;
    ttsNextPlayIndex = 0;
    ttsFetchQueue = [];
    ttsReadyQueue = {};
    ttsRetryCount = {};
    nextFetchIndex = 0;
    nextChapterParagraphs = [];
    try { window.TTS.clearPreloadCache(); } catch {}
    try { if (nextPreloadTimer) clearInterval(nextPreloadTimer); } catch {}
    nextPreloadTimer = null;
    nextChapterPreloadStarted = false;

    document.getElementById('tts-play').hidden = false;
    document.getElementById('tts-pause').hidden = true;
    document.querySelectorAll('.tts-highlight').forEach(el => {
        el.classList.remove('tts-highlight');
    });
    updateTTSProgress();
}

function ensurePlaybackStopped() {
    if (!ttsStopping) {
        ttsStopping = releasePlayback().finally(() => { ttsStopping = null; });
    } else if (globalAudioContext) {
        // 跳段时可能已经在触摸事件中解锁了新上下文，旧的清理任务只会关闭旧上下文。
        return Promise.all([ttsStopping, stopGlobalPlayer()]);
    }
    return ttsStopping;
}

async function ttsStop(isChapterEnd = false, reason = '') {
    window.stopMimoPreview?.();
    const endHere = isChapterEnd && window.Listening?.chapterOnly();
    if (!isChapterEnd || endHere || !ttsAutoAdvance || CHAPTER_INDEX >= TOTAL_CHAPTERS - 1) {
        window.Listening?.clear();
    }
    requestedStart = null;
    showPlaybackFailure(null);
    const revision = ++playbackRevision;
    await ensurePlaybackStopped();
    if (revision !== playbackRevision) return;
    // 如果是章节结束且开启了自动翻页
    if (endHere) {
        updateTTSStatus('本章朗读完成，已按定时停止');
    } else if (isChapterEnd && ttsAutoAdvance && CHAPTER_INDEX < TOTAL_CHAPTERS - 1) {
        updateTTSStatus('本章朗读完成，正在跳转下一章...');
        scheduleNextChapter();
    } else if (isChapterEnd) {
        updateTTSStatus(CHAPTER_INDEX === TOTAL_CHAPTERS - 1 ? '全书朗读完成' : '本章朗读完成');
    } else {
        updateTTSStatus(reason || '已停止');
    }
}

// 为了向后兼容，保留这个函数但它不再被使用
function startPreloading() {
    // 由新的队列系统自动处理
}

// 清除TTS音频缓存
async function clearTTSCache() {
    if (!await Dialogs.confirm({
        title: '清空全部朗读缓存？',
        message: '朗读将停止，当前浏览器和服务端的所有缓存音频都会被删除。下次播放需要重新生成。',
        action: '停止并清空', danger: true,
    })) return;
    try {
        await ttsStop();
        const [local, server] = await Promise.allSettled([
            window.TTS.clearIDBPreload(),
            fetch('/api/tts/cache', { method: 'DELETE' }).then(async response =>
                response.ok && (await response.json()).success)
        ]);
        knownMissingKeys.clear();
        refreshOpenPreloadPanel();
        const failed = [];
        if (!local.value) failed.push('浏览器');
        if (!server.value) failed.push('服务端');
        window.DiskCache?.refresh();
        updateTTSStatus(failed.length ? failed.join('和') + '缓存清除失败' : '缓存已清除');
    } catch (e) {
        console.error('[TTS] 清除缓存失败:', e);
        updateTTSStatus('清除缓存失败: ' + e.message);
    }
}

// 暴露给全局
window.clearTTSCache = clearTTSCache;

// 依赖的脚本已加载即可启动，刷新和历史返回不重复播放。
async function checkAutoPlay() {
    if (!IS_AUTOPLAY_JUMP && !CONTINUE_LISTENING) return;
    window.history.replaceState({}, '', bookReadUrl(CHAPTER_INDEX));
    if (playbackRevision !== 0) return;
    if (!document.getElementById('tts-panel').classList.contains('visible')) toggleTTSPanel();
    if (window.Listening?.expired()) {
        window.Listening.clear();
        updateTTSStatus('定时时间已到，已停止朗读');
        return;
    }
    if (!CONTINUE_LISTENING) return ttsPlay(false, null, true);

    // 书架可能来自浏览器历史，按最新记录校验后再开始播放。
    const revision = playbackRevision;
    const position = await initialProgress;
    if (revision !== playbackRevision) return;
    if (position?.expired) {
        stopForFailure(new Error('LAN_PAIRING_EXPIRED:配对已过期'), null, true);
        return;
    }
    const para = shelfStartIndex(position);
    if (para !== null) return ttsPlay(true, para, true);
}

// 从书架续听及重新配对后的重试都必须按服务端最新章节定位。
function shelfStartIndex(position) {
    if (!canResume(position)) {
        updateTTSStatus('未找到有效进度，请选择朗读起点');
        return null;
    }
    const para = position.paragraph_index ?? 0;
    if (position.chapter_index !== CHAPTER_INDEX) {
        window.location.replace(bookReadUrl(position.chapter_index, { resume: '1', para, listen: '1' }));
        return null;
    }
    if (para >= ttsParagraphs.length) {
        updateTTSStatus('保存的段落已不存在，请重新选择朗读起点');
        return null;
    }
    return para;
}

document.addEventListener('DOMContentLoaded', () => { checkAutoPlay(); }, { once: true });

// 段落工具优先定位当前视野内的正文，避免直接跳回章首。
document.getElementById('paragraph-fab').onclick = () => {
    if (document.getElementById('paragraph-toolbar').style.display !== 'none') {
        hideParagraphToolbar();
        return;
    }
    if (!ttsParagraphs.length) initTTSParagraphs(false);
    const view = mainEl.getBoundingClientRect();
    const index = ttsParagraphs.findIndex(({ node }) => {
        const rect = node.getBoundingClientRect();
        return rect.bottom > view.top && rect.top < view.bottom;
    });
    if (index < 0) return showMessage('info', '当前没有可选段落');
    UI.selectParagraph(index, 'auto');
};

// 创建翻页效果层（纯 CSS）
const pageTurnOverlay = document.createElement('div');
pageTurnOverlay.className = 'page-turn-overlay';
pageTurnOverlay.id = 'page-turn-overlay';
document.body.appendChild(pageTurnOverlay);

// 显示/隐藏段落工具栏
function showParagraphToolbar() { UI.showToolbar(); }

function hideParagraphToolbar() { UI.hideToolbar(); }

// 选择上一段
function selectPrevParagraph() { UI.selectPrevParagraph(); }

// 选择下一段
function selectNextParagraph() { UI.selectNextParagraph(); }

// 仿真翻页效果：动态生成翻页纸张，提高真实感（纯 CSS 备选）
function showPageTurnEffect(direction) {
    const overlay = document.getElementById('page-turn-overlay');
    if (!overlay) return;
    overlay.innerHTML = '';
    overlay.className = 'page-turn-overlay ' + (direction === 'left' ? 'page-turn-left' : 'page-turn-right');

    const sheet = document.createElement('div');
    sheet.className = 'page-turn-sheet';
    overlay.appendChild(sheet);

    // 动画结束后清理
    setTimeout(() => {
        overlay.className = 'page-turn-overlay';
        overlay.innerHTML = '';
    }, 650);
}

// 翻页导航函数
let turningChapter = false;
window.addEventListener('pagehide', () => {
    if (!turningChapter) window.ttsStop?.();
    turningChapter = false;
});

function turnChapter(url, direction, event) {
    if (!url || (event && (event.defaultPrevented || event.button !== 0 ||
        event.ctrlKey || event.shiftKey || event.metaKey || event.altKey))) return;
    event?.preventDefault();
    if (turningChapter) return;
    turningChapter = true;
    window.ttsStop?.();
    window.ReadingPosition?.prepareNavigation?.(url);
    if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) showPageTurnEffect(direction);
    window.location.href = url;
}

function goToPrevChapter(event) {
    turnChapter(document.querySelector('[data-prev-url]')?.dataset.prevUrl, 'right', event);
}

function goToNextChapter(event) {
    turnChapter(document.querySelector('[data-next-url]')?.dataset.nextUrl, 'left', event);
}

// 暴露到全局
window.goToPrevChapter = goToPrevChapter;
window.goToNextChapter = goToNextChapter;

// 从选中段落开始朗读
async function startReadFromHere() { await UI.startHere(); }

// 保存进度到选中段落
async function saveProgressToHere() { await UI.saveProgressHere(); }

// 复制段落文本
function copyParagraphText() { try { UI.copySelectedText(); } catch {} }

// 暴露段落工具栏函数到全局作用域
window.startReadFromHere = startReadFromHere;
window.saveProgressToHere = saveProgressToHere;
window.copyParagraphText = copyParagraphText;
window.selectPrevParagraph = selectPrevParagraph;
window.selectNextParagraph = selectNextParagraph;
window.showParagraphToolbar = showParagraphToolbar;
window.hideParagraphToolbar = hideParagraphToolbar;

window.addEventListener('load', function(){
    if (Number.isInteger(pendingResumeParagraph) && pendingResumeParagraph >= 0) initTTSParagraphs(false);
});
// === Index-TTS 扩展功能 ===
async function loadIndexTTSUploadedAudios() {
    const url = document.getElementById('indextts-url').value;
    if (!url) return;

    try {
        const resp = await fetch(`/api/indextts/uploaded_audios?api_url=${encodeURIComponent(url)}`);
        const audios = await readTTSResponse(resp);
        if (!Array.isArray(audios)) throw new Error('参考音频列表格式错误');
        if (document.getElementById('indextts-url').value !== url) return;

        const select = document.getElementById('indextts-spk-server');
        select.innerHTML = '<option value="">-- 选择服务器音频 --</option>';

        audios.forEach(audio => {
            const opt = document.createElement('option');
            // 优先使用 relative_path，这样服务器可以正确找到文件
            opt.value = audio.relative_path || audio.path;
            opt.textContent = audio.filename;
            select.appendChild(opt);
        });
        select.style.display = 'block';
        showMessage('success', `已加载 ${audios.length} 个参考音频`);
    } catch (e) {
        console.error(e);
        showMessage('error', '加载参考音频列表失败：' + e.message);
    }
}

async function indexttsControl(command) {
    const url = document.getElementById('indextts-url').value;
    const actionName = command === 'restart' ? '重启' : '停止';
    if (!await Dialogs.confirm({
        title: actionName + ' Index-TTS 服务？', message: '正在生成的语音可能会中断。',
        action: actionName + '服务', danger: true,
    })) return;

    try {
        await readTTSResponse(await fetch(`/api/indextts/control?command=${command}&api_url=${encodeURIComponent(url)}`));
        showMessage('success', `已发送${actionName}命令`);
    } catch (e) {
        showMessage('warn', '未能确认命令执行结果：' + e.message);
    }
}

async function loadIndexTTSPresets() {
    const url = document.getElementById('indextts-url').value;
    if (!url) return;
    try {
        const resp = await fetch(`/api/indextts/presets?api_url=${encodeURIComponent(url)}`);
        const presets = await readTTSResponse(resp);
        if (!Array.isArray(presets)) throw new Error('预设列表格式错误');
        if (document.getElementById('indextts-url').value !== url) return;
        const select = document.getElementById('indextts-preset-select');
        select.innerHTML = '<option value="">-- 加载预设 --</option>';
        window._indextts_presets = presets;
        presets.forEach(p => {
            const opt = document.createElement('option');
            opt.value = p.name;
            opt.textContent = p.name;
            select.appendChild(opt);
        });
        showMessage('success', `已加载 ${presets.length} 个预设`);
    } catch (e) { showMessage('error', '加载预设失败：' + e.message); }
}

function loadIndexTTSPreset(name) {
    if (!name || !window._indextts_presets) return;
    const preset = window._indextts_presets.find(p => p.name === name);
    if (!preset) return;

    document.getElementById('indextts-emo-alpha').value = preset.emo_weight ?? 1;
    document.getElementById('indextts-emo-text').value = preset.emo_text ?? '';
    document.getElementById('indextts-use-random').checked = preset.emo_random === true;
    if (typeof preset.use_emo_text === 'boolean') {
        document.getElementById('indextts-use-emo-text').checked = preset.use_emo_text;
    }
    document.getElementById('indextts-max-text-tokens').value = preset.max_tokens ?? 120;
    document.getElementById('indextts-interval-silence').value = preset.interval_silence ?? 200;
    document.getElementById('indextts-do-sample').checked = preset.do_sample !== false;
    document.getElementById('indextts-top-p').value = preset.top_p ?? 0.8;
    document.getElementById('indextts-top-k').value = preset.top_k ?? 30;
    document.getElementById('indextts-temperature').value = preset.temperature ?? 0.8;
    document.getElementById('indextts-length-penalty').value = preset.length_penalty ?? 0;
    document.getElementById('indextts-num-beams').value = preset.num_beams ?? 3;
    document.getElementById('indextts-repetition-penalty').value = preset.repetition_penalty ?? 10;
    document.getElementById('indextts-max-mel-tokens').value = preset.max_mel_tokens ?? 1500;

    if (saveTTSSettings()) showMessage('success', `已加载预设 ${name}`);
}

async function saveIndexTTSPreset() {
    const name = (await Dialogs.prompt({
        title: '保存 Index-TTS 预设', label: '预设名称', action: '保存预设',
    }))?.trim();
    if (!name) return;
    const url = document.getElementById('indextts-url').value;

    const preset = {
        name: name,
        emo_control_method: "1",
        emo_weight: parseFloat(document.getElementById('indextts-emo-alpha').value),
        emo_vector: [],
        emo_text: document.getElementById('indextts-emo-text').value,
        emo_random: document.getElementById('indextts-use-random').checked,
        use_emo_text: document.getElementById('indextts-use-emo-text').checked,
        max_tokens: parseInt(document.getElementById('indextts-max-text-tokens').value),
        interval_silence: parseInt(document.getElementById('indextts-interval-silence').value),
        do_sample: document.getElementById('indextts-do-sample').checked,
        top_p: parseFloat(document.getElementById('indextts-top-p').value),
        top_k: parseInt(document.getElementById('indextts-top-k').value),
        temperature: parseFloat(document.getElementById('indextts-temperature').value),
        length_penalty: parseFloat(document.getElementById('indextts-length-penalty').value),
        num_beams: parseInt(document.getElementById('indextts-num-beams').value),
        repetition_penalty: parseFloat(document.getElementById('indextts-repetition-penalty').value),
        max_mel_tokens: parseInt(document.getElementById('indextts-max-mel-tokens').value)
    };

    try {
        const response = await fetch(`/api/indextts/presets?api_url=${encodeURIComponent(url)}`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(preset)
        });
        await readTTSResponse(response);
        showMessage('success', '预设保存成功');
        if (document.getElementById('indextts-url').value === url) await loadIndexTTSPresets();
    } catch (e) {
        showMessage('error', "保存失败: " + e.message);
    }
}
