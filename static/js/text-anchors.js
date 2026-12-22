(() => {
  const colors = ['yellow', 'green', 'blue', 'pink'];
  const whitespace = /[\s\x1c-\x1f\x85]+/g;
  const compact = s => s.replace(whitespace, '').replace(/[A-Z]/g, c => c.toLowerCase());

  // 旧浏览器把色块放在滚动容器里，不给正文包标签，保持选区、段落和朗读节点不变。
  function overlay(content, main, textRects) {
    const layer = document.createElement('div');
    layer.className = 'reader-highlights';
    layer.setAttribute('aria-hidden', 'true');
    layer.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;user-select:none';
    main.append(layer);
    let groups;
    function draw() {
      const origin = layer.getBoundingClientRect();
      const fragment = document.createDocumentFragment();
      for (const [color, ranges] of groups) {
        for (const range of ranges) {
          for (const rect of textRects(range)) {
            if (!rect.width || !rect.height) continue;
            const mark = document.createElement('span');
            mark.className = 'reader-' + color;
            Object.assign(mark.style, {
              position: 'absolute', left: rect.left - origin.left + 'px', top: rect.top - origin.top + 'px',
              width: rect.width + 'px', height: rect.height + 'px',
            });
            fragment.append(mark);
          }
        }
      }
      layer.replaceChildren(fragment);
    }
    if (window.ResizeObserver) {
      const resize = new ResizeObserver(draw);
      resize.observe(content);
      resize.observe(main);
    } else window.addEventListener('resize', draw);
    document.fonts?.addEventListener?.('loadingdone', draw);
    return next => { groups = next; draw(); };
  }

  window.createTextAnchors = function (content, main) {
    // 每章只建立一次偏移表。元素边界的 offset 是子节点序号，文本边界则是 UTF-16 偏移。
    const spans = new WeakMap();
    const nodes = [];
    let text, searchable, fallback;
    function index() {
      if (text !== undefined) return;
      let length = 0;
      const parts = [];
      function visit(node) {
        const start = length;
        if (node.nodeType === 3) {
          parts.push(node.data);
          length += node.data.length;
        } else {
          for (const child of node.childNodes) visit(child);
        }
        const span = { node, start, end: length };
        spans.set(node, span);
        if (node.nodeType === 3 && length > start) {
          span.index = nodes.length;
          nodes.push(span);
        }
      }
      visit(content);
      text = parts.join('');
    }

    function offset(node, n) {
      const span = spans.get(node);
      if (node.nodeType === 3) return span.start + n;
      return spans.get(node.childNodes[n])?.start ?? span.end;
    }

    function cutsPair(i) {
      return /[\uDC00-\uDFFF]/.test(text[i]) && /[\uD800-\uDBFF]/.test(text[i - 1]);
    }

    function anchor(start, end) {
      if (cutsPair(start)) start--;
      if (cutsPair(end)) end++;
      const raw = text.slice(start, end);
      const quote = raw.trim();
      if (!quote) return null;
      start += raw.length - raw.trimStart().length;
      end = start + quote.length;
      const left = Math.max(0, start - 40), right = Math.min(text.length, end + 40);
      return {
        quote, start, end,
        prefix: text.slice(left + Number(cutsPair(left)), start),
        suffix: text.slice(end, right - Number(cutsPair(right))),
      };
    }

    function selection() {
      const selected = window.getSelection();
      if (!selected || selected.isCollapsed || selected.rangeCount !== 1) return null;
      const r = selected.getRangeAt(0);
      if (!content.contains(r.startContainer) || !content.contains(r.endContainer)) return null;
      index();
      return anchor(offset(r.startContainer, r.startOffset), offset(r.endContainer, r.endOffset));
    }

    function paragraph(node) {
      if (!content.contains(node)) return null;
      index();
      const span = spans.get(node);
      return anchor(span.start, span.end);
    }

    // 用行框而非屏幕命中测试。书签抽屉打开时，正文可能被遮住。
    function bookmark() {
      index();
      const viewport = main.getBoundingClientRect();
      const probe = document.createRange();
      const line = viewport.top + 6;
      let low = 0, high = nodes.length, first;
      while (low < high) {
        const mid = (low + high) >>> 1;
        let i = mid, box;
        // 跳过缩进空白、隐藏注释，不改变原有的字符位置。
        for (; i < high; i++) {
          if (!nodes[i].node.data.trim()) continue;
          probe.selectNodeContents(nodes[i].node);
          box = probe.getBoundingClientRect();
          if (box.width && box.height) break;
        }
        if (i < high && box.bottom <= line) low = i + 1;
        else {
          if (i < high) first = nodes[i];
          high = mid;
        }
      }
      if (!first) return null;
      const { node, start, end } = first;
      low = 0;
      high = end - start - 1;
      while (low < high) {
        const mid = (low + high) >>> 1;
        probe.setStart(node, mid);
        probe.setEnd(node, mid + 1);
        if (probe.getBoundingClientRect().bottom <= line) low = mid + 1;
        else high = mid;
      }
      probe.setStart(node, low);
      probe.setEnd(node, low + 1);
      if (probe.getBoundingClientRect().top >= viewport.bottom) return null;
      const block = node.parentElement.closest('p, li, div, h1, h2, h3, h4, h5, h6, pre, td, th, blockquote');
      const limit = Math.min(start + low + 64, spans.get(block)?.end ?? end);
      return anchor(start + low, limit - Number(cutsPair(limit)));
    }

    function nodeAt(position) {
      let low = 0, high = nodes.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (nodes[mid].end <= position) low = mid + 1;
        else high = mid;
      }
      return nodes[low];
    }

    function range(start, end) {
      const a = nodeAt(start), b = nodeAt(end - 1);
      const r = document.createRange();
      r.setStart(a.node, start - a.start);
      r.setEnd(b.node, end - b.start);
      return r;
    }

    // 跨段的 Range 还会返回整块段落的矩形。逐个文本节点绘制，避免重复叠色和覆盖空白。
    function* textRects(r) {
      if (r.startContainer === r.endContainer) {
        yield* r.getClientRects();
        return;
      }
      const first = spans.get(r.startContainer).index, last = spans.get(r.endContainer).index;
      const part = document.createRange();
      for (let i = first; i <= last; i++) {
        const { node } = nodes[i];
        part.setStart(node, i === first ? r.startOffset : 0);
        part.setEnd(node, i === last ? r.endOffset : node.data.length);
        yield* part.getClientRects();
      }
    }

    function locate(item) {
      if (!item?.quote) return null;
      index();
      const { quote, start, end, prefix, suffix } = item;
      // 换版后，原偏移可能恰好落在另一处相同的摘录。上下文也吻合才直接采用。
      const atOffset = Number.isSafeInteger(start) && start >= 0 && end === start + quote.length &&
        text.startsWith(quote, start);
      const hasLeft = Boolean(prefix?.trim()), hasRight = Boolean(suffix?.trim());
      const possible = Number(hasLeft) + Number(hasRight);
      const scoreAt = i => Number(hasLeft && text.endsWith(prefix, i)) +
        Number(hasRight && text.startsWith(suffix, i + quote.length));
      if (atOffset && scoreAt(start) === possible) return range(start, end);

      let best = 0, found = -1, count = 0;
      for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) {
        count++;
        const score = scoreAt(i);
        if (score > best) { best = score; found = i; }
        else if (score === best) found = -1;
        if (found < 0 && best === possible) break;
      }
      if (atOffset && count === 1) return range(start, end);
      return found < 0 ? null : range(found, found + quote.length);
    }

    function hitTest(item, x, y) {
      const r = locate(item);
      if (!r) return false;
      for (const rect of textRects(r)) {
        if (rect.width && rect.height && x >= rect.left && x <= rect.right &&
            y >= rect.top && y <= rect.bottom) return true;
      }
      return false;
    }

    function search(query, occurrence = 0) {
      const needle = compact(query);
      if (!needle || !Number.isSafeInteger(occurrence) || occurrence < 0) return null;
      index();
      searchable ??= compact(text);
      let start = -needle.length;
      for (let i = 0; i <= occurrence; i++) {
        start = searchable.indexOf(needle, start + needle.length);
        if (start < 0) return null;
      }
      // 只需把命中点之前和内部的空白加回，避免另存一份逐字符映射。
      let end = start + needle.length;
      for (const m of text.matchAll(whitespace)) {
        if (m.index >= end) break;
        if (m.index <= start) start += m[0].length;
        end += m[0].length;
      }
      return range(start, end);
    }

    function paint(items, current) {
      const groups = new Map(colors.map(color => [color, []]));
      for (const item of items) {
        const r = locate(item);
        if (r) groups.get(item.color)?.push(r);
      }
      groups.set('current', current ? [current] : []);
      if (window.CSS?.highlights && window.Highlight) {
        for (const [color, ranges] of groups) {
          const name = 'reader-' + color;
          if (!ranges.length) { CSS.highlights.delete(name); continue; }
          const highlight = new Highlight(...ranges);
          if (color === 'current') highlight.priority = 1;
          CSS.highlights.set(name, highlight);
        }
      } else if (fallback || items.length || current) {
        fallback ??= overlay(content, main, textRects);
        fallback(groups);
      }
    }

    function reveal(r) {
      if (!r) return false;
      const line = Array.from(r.getClientRects()).find(rect => rect.width && rect.height);
      if (!line) return false;
      window.ReadingPosition?.ignoreScroll?.();
      main.scrollTop += line.top - main.getBoundingClientRect().top - main.clientHeight * 0.3;
      return true;
    }

    return { selection, paragraph, bookmark, locate, hitTest, search, paint, reveal };
  };
})();
