// Small lists retain their original DOM. Large lists can use measured heights.
export function createVirtualList(host, viewport, rowHeight, {measure = false, threshold = 100, onMount = () => {}, onUnmount = () => {}} = {}) {
  let rows = [], indices = new Map(), mounted = new Map(), frame = 0;
  let markup, idOf, lastHtml;
  const overscan = 8;
  const rowObserver=measure&&typeof ResizeObserver!=='undefined'?new ResizeObserver(schedule):null;
  let heights = new Map(), changes = new Float64Array(1), indexedLength = 0, layoutWidth = 0;
  function adjust(index, delta) {
    for (let i = index + 1; i < changes.length; i += i & -i) changes[i] += delta;
  }
  function topOf(index) {
    let offset = index * rowHeight;
    if (!measure) return offset;
    for (let i = index; i > 0; i -= i & -i) offset += changes[i];
    return offset;
  }
  function rowAt(pixel) {
    if (!measure) return Math.min(rows.length, Math.max(0, Math.floor(pixel / rowHeight)));
    let lo = 0, hi = indexedLength;
    while (lo < hi) {
      const middle = (lo + hi) >>> 1;
      if (topOf(middle + 1) <= pixel) lo = middle + 1;
      else hi = middle;
    }
    return lo;
  }
  function reindexHeights() {
    changes = new Float64Array(measure ? rows.length + 1 : 1);
    for (const [id, height] of heights) {
      const index = indices.get(id);
      if (index === undefined) heights.delete(id);
      else adjust(index, height - rowHeight);
    }
  }
  function render() {
    if (rows.length <= threshold) {
      const html = rows.map(markup).join('');
      if (lastHtml !== html || mounted.size) {
        onUnmount(host);
        host.innerHTML = html;
        onMount(host);
      }
      lastHtml = html;
      if (mounted.size) {
        host.style.height = '';
        rowObserver?.disconnect();mounted.clear();
      }
      return;
    }

    if (!mounted.size) { onUnmount(host); host.innerHTML = ''; }
    lastHtml = undefined;
    host.style.position = 'relative';
    const offset = host.offsetTop;
    let top = Math.max(0, viewport.scrollTop - offset);
    const originalAnchor = rowAt(top);
    const nearEnd = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 32;
    const resized = measure && host.clientWidth !== layoutWidth;
    const establishedWidth = layoutWidth > 0;
    const insideAnchor = top - topOf(originalAnchor);
    if (resized) {
      layoutWidth = host.clientWidth;
      heights.clear();
      reindexHeights();
    }
    host.style.height = topOf(rows.length) + 'px';
    if (resized && establishedWidth) {
      viewport.scrollTop = nearEnd ? viewport.scrollHeight :
        offset + topOf(originalAnchor) + Math.min(insideAnchor, rowHeight - 1);
      top = Math.max(0, viewport.scrollTop - offset);
    }
    const anchor = rowAt(top);
    const start = Math.max(0, rowAt(top) - overscan);
    const end = Math.min(rows.length, rowAt(top + viewport.clientHeight) + overscan + 1);
    const needed = new Map();
    for (let i = start; i < end; i++) needed.set(idOf(rows[i]), i);
    const focusRow = document.activeElement?.closest('[data-virtual-row]');
    if (focusRow?.parentNode === host && indices.has(focusRow.dataset.virtualRow)) {
      const id = focusRow.dataset.virtualRow;
      needed.set(id, indices.get(id));
    }

    for (const [id, node] of mounted) {
      if (!needed.has(id)) {
        onUnmount(node);
        rowObserver?.unobserve(node);node.remove();
        mounted.delete(id);
      }
    }
    for (const [id, index] of [...needed].sort((a, b) => a[1] - b[1])) {
      const html = markup(rows[index]);
      let node = mounted.get(id);
      if (!node) {
        node = document.createElement('div');
        node.className = 'virtual-row';
        node.dataset.virtualRow = id;
        const next = [...host.children].find(el => indices.get(el.dataset.virtualRow) > index);
        host.insertBefore(node, next ?? null);
        mounted.set(id, node);rowObserver?.observe(node);
      }
      node.style.top = topOf(index) + 'px';
      if (!measure) node.style.height = rowHeight + 'px';
      if (node.markup !== html) {
        // Keep the editing input alive when background state changes its row.
        if (focusRow === node && node.querySelector('form input') && html.includes('<form')) continue;
        onUnmount(node);
        node.innerHTML = html;
        node.markup = html;
        onMount(node);
      }
    }
    if (measure) {
      let anchorShift = 0, changed = false;
      for (const [id, index] of needed) {
        const height = Math.max(1, mounted.get(id).offsetHeight);
        const previous = heights.get(id) ?? rowHeight;
        if (height === previous) continue;
        const delta = height - previous;
        heights.set(id, height);
        adjust(index, delta);
        if (index < anchor) anchorShift += delta;
        changed = true;
      }
      if (changed) {
        host.style.height = topOf(rows.length) + 'px';
        for (const [id, index] of needed) mounted.get(id).style.top = topOf(index) + 'px';
        if (nearEnd) viewport.scrollTop = viewport.scrollHeight;
        else if (anchorShift) viewport.scrollTop += anchorShift;
        schedule();
      }
    }
  }

  function set(next, key, format) {
    const previousPosition = viewport.scrollTop;
    const offset = host.offsetTop;
    const anchor = idOf && rows[rowAt(previousPosition - offset)];
    const anchorId = anchor && idOf(anchor);
    const previousIndex = indices.get(anchorId);
    idOf = key;
    markup = format;
    const previousTop = previousIndex === undefined ? 0 : topOf(previousIndex);
    if (rows !== next || indexedLength !== next.length) {
      rows = next;
      indexedLength = rows.length;
      indices = new Map(rows.map((row, i) => [key(row), i]));
      if (measure) reindexHeights();
    }
    render();
    const index = indices.get(anchorId);
    if (rows.length > threshold && index !== undefined && previousIndex !== undefined && index !== previousIndex) {
      viewport.scrollTop = previousPosition + topOf(index) - previousTop;
      render();
    }
  }
  function schedule() {
    if (frame || rows.length <= threshold) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (host.isConnected && host.getClientRects().length && !viewport.closest('[inert]')) render();
    });
  }
  viewport.addEventListener('scroll', schedule, {passive:true});
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
  observer?.observe(viewport);
  return {
    set,
    render,
    reveal(id) {
      if (rows.length <= threshold || !indices.has(id)) return;
      const top = host.offsetTop + topOf(indices.get(id));
      if (top < viewport.scrollTop || top + rowHeight > viewport.scrollTop + viewport.clientHeight) {
        viewport.scrollTop = Math.max(0, top - viewport.clientHeight / 2);
        render();
      }
    },
    dispose() {
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();rowObserver?.disconnect();
      viewport.removeEventListener?.('scroll', schedule);
    }
  };
}
