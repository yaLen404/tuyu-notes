// 笔迹使用固定坐标系，拖动分栏、改变窗口大小时由 SVG 等比缩放。
const WIDTH = 1000;
const PAGE_HEIGHT = 500;
const ERASER_RADIUS = 8;
const COLORS = ['#e9e9ee', '#81b6ff', '#ff9189', '#f5c768', '#76d9b1'];
const NAMES = ['白色', '蓝色', '红色', '黄色', '绿色'];
const SIZES = [2, 4, 8];
// 旧笔迹没有高度前缀，默认使用一页。加纸只改变纵向坐标范围。
export const INK_LINE = /^\s*<!--fyn-ink:(?:(\d+):)?(\[.*\])-->\s*$/;

export function inkLine({ height = PAGE_HEIGHT, strokes }) {
  const prefix = height === PAGE_HEIGHT ? '' : height + ':';
  return '<!--fyn-ink:' + prefix + JSON.stringify(strokes) + '-->';
}

// 只接受数值坐标和已知笔型，不能直接把笔记里的 SVG 或样式写进页面。
export function readInk(line) {
  const match = INK_LINE.exec(line);
  if (!match) return null;
  try {
    const height = match[1] ? Number(match[1]) : PAGE_HEIGHT;
    if (!Number.isSafeInteger(height) || height < PAGE_HEIGHT) return null;
    const strokes = JSON.parse(match[2]);
    if (!Array.isArray(strokes) || !strokes.every(s => s
      && Number.isInteger(s.color) && COLORS[s.color] && SIZES.includes(s.width)
      && Array.isArray(s.points) && s.points.length >= 2 && s.points.length % 2 === 0
      && s.points.every((v, i) => Number.isInteger(v) && v >= 0 && v <= (i % 2 ? height : WIDTH))
      && (s.pressures === undefined || (Array.isArray(s.pressures)
        && s.pressures.length * 2 === s.points.length
        && s.pressures.every(v => Number.isInteger(v) && v >= 0 && v <= 1000)))
    )) return null;
    return { height, strokes: strokes.map(({ color, width, points, pressures }) =>
      pressures ? { color, width, points, pressures } : { color, width, points }) };
  } catch { return null; }
}

// 以采样点为控制点，连接相邻中点。单击也留一个圆点。
function pathData(p, start = 'M') {
  let d = `${start}${p[0]} ${p[1]}`;
  for (let i = 2; i < p.length - 2; i += 2) {
    d += `Q${p[i]} ${p[i + 1]} ${(p[i] + p[i + 2]) / 2} ${(p[i + 1] + p[i + 3]) / 2}`;
  }
  return d + `L${p.at(-2)} ${p.at(-1)}`;
}

// 沿笔迹两侧按采样压力偏移，再用圆头封口。中等压力对应工具栏选中的笔宽。
// 整笔仍是一个路径，预览、橡皮擦和撤销都使用同一份轮廓。
function pressurePath({ points: p, pressures, width }) {
  const radius = i => width * (0.25 + 1.5 * pressures[i] / 1000) / 2;
  const first = radius(0);
  if (p.length === 2) {
    return `M${p[0] - first} ${p[1]}a${first} ${first} 0 1 0 ${2 * first} 0a${first} ${first} 0 1 0 ${-2 * first} 0Z`;
  }
  const left = [], right = [];
  const round = v => Math.round(v * 100) / 100;
  for (let i = 0; i < p.length; i += 2) {
    const prev = Math.max(i - 2, 0), next = Math.min(i + 2, p.length - 2);
    let dx = p[next] - p[prev], dy = p[next + 1] - p[prev + 1];
    if (!dx && !dy) {
      dx = p[i] - p[prev];
      dy = p[i + 1] - p[prev + 1];
    }
    const scale = radius(i / 2) / (Math.hypot(dx, dy) || 1);
    left.push(round(p[i] - dy * scale), round(p[i + 1] + dx * scale));
    const j = p.length - i - 2;
    right[j] = round(p[i] + dy * scale);
    right[j + 1] = round(p[i + 1] - dx * scale);
  }
  const last = radius(pressures.length - 1);
  return pathData(left) + pathData(right, `A${last} ${last} 0 0 0 `)
    + `A${first} ${first} 0 0 0 ${left[0]} ${left[1]}Z`;
}

function strokeHtml(s) {
  if (s.pressures) return `<path fill="${COLORS[s.color]}" d="${pressurePath(s)}"/>`;
  return `<path stroke="${COLORS[s.color]}" stroke-width="${s.width}" d="${pathData(s.points)}"/>`;
}

export function inkSvg({ strokes, height = PAGE_HEIGHT }, editable = false) {
  return `<svg class="ink-paper" viewBox="0 0 ${WIDTH} ${height}" fill="none" stroke-linecap="round"`
    + ` stroke-linejoin="round" aria-label="手写块"${editable ? ' tabindex="0"' : ''}>`
    + strokes.map(strokeHtml).join('') + '</svg>';
}

function button(action, label, content) {
  return `<button type="button" data-ink="${action}" aria-label="${label}" title="${label}">${content}</button>`;
}

function icon(d) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${d}"/></svg>`;
}

const toolbar = '<div class="ink-tools" role="group" aria-label="手写工具">'
  + '<div>' + button('pen', '画笔', icon('M4 16 16 4a2.8 2.8 0 0 1 4 4L8 20l-5 1zM14 6l4 4'))
  + button('eraser', '橡皮擦（整笔擦除）', icon('M7 20 3 16a2 2 0 0 1 0-3L13 3a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3l-9 9H7ZM7 9l9 7M12 20h9')) + '</div>'
  + '<div>' + COLORS.map((color, i) => button('color-' + i, NAMES[i], `<i style="background:${color}"></i>`)).join('') + '</div>'
  + '<div>' + SIZES.map((size, i) => button('size-' + size, ['细笔', '中笔', '粗笔'][i],
    `<i style="width:${size + 2}px"></i>`)).join('') + '</div>'
  + '<div>' + button('back', '撤回最后一笔', icon('M9 5 3 11l6 6M3 11h11a6 6 0 0 1 6 6v2'))
  + button('clear', '清空笔迹（可用 Ctrl+Z 撤销）', '清空') + '</div></div>';

export function handwritingHtml(block) {
  return toolbar + '<div class="ink-sheet">' + inkSvg(block, true)
    + `<span class="ink-eraser-cursor" aria-hidden="true" style="width:${2 * ERASER_RADIUS}px" hidden></span></div>`
    + '<div class="ink-extend" role="separator" tabindex="0" aria-orientation="horizontal"'
    + ' aria-label="调整纸张高度" title="上下拖动调整纸张高度，也可用 ↑ ↓ 键"></div>';
}

// 只收回空白，给最下方的笔尖留出空间。旧笔迹可能刚好压在纸边。
function minPaperHeight(block) {
  let bottom = PAGE_HEIGHT;
  for (const { points, width } of block.strokes) {
    for (let i = 1; i < points.length; i += 2) bottom = Math.max(bottom, points[i] + width);
  }
  return Math.min(bottom, block.height);
}

// 用与显示完全相同的曲线做命中检测，快速划过时在相邻事件间补采样。
function makeEraser(svg) {
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.lineCap = ctx.lineJoin = 'round';
  const paths = [...svg.children].map(el => ({
    el, box: el.getBBox(), path: new Path2D(el.getAttribute('d')), width: Number(el.getAttribute('stroke-width')),
  }));
  let last;
  return (x, y, radius) => {
    const [x0, y0] = last || [x, y];
    const steps = Math.max(1, Math.ceil(Math.hypot(x - x0, y - y0) / radius));
    for (const { el, box, path, width } of paths) {
      const pad = radius + width / 2;
      if (el.style.display === 'none' || Math.max(x0, x) < box.x - pad
        || Math.min(x0, x) > box.x + box.width + pad || Math.max(y0, y) < box.y - pad
        || Math.min(y0, y) > box.y + box.height + pad) continue;
      ctx.lineWidth = width + 2 * radius;
      for (let j = 1; j <= steps; j++) {
        const px = x0 + (x - x0) * j / steps, py = y0 + (y - y0) * j / steps;
        // 压感笔迹是填充轮廓，需要同时检测轮廓内部和橡皮覆盖的边缘。
        if ((!width && ctx.isPointInPath(path, px, py)) || ctx.isPointInStroke(path, px, py)) {
          el.style.display = 'none';
          break;
        }
      }
    }
    last = [x, y];
  };
}

export function bindHandwriting(root, block, commit) {
  const svg = root.querySelector('.ink-paper');
  const tools = root.querySelector('.ink-tools');
  block.height ??= PAGE_HEIGHT;
  const last = block.strokes.at(-1);
  let tool = 'pen', color = last?.color ?? 0, width = last?.width ?? 4;
  let drag = null;
  const cursor = root.querySelector('.ink-eraser-cursor');
  const extend = root.querySelector('.ink-extend');
  let resize = null;

  function showHeight(height) {
    svg.setAttribute('viewBox', `0 0 ${WIDTH} ${height}`);
    extend.setAttribute('aria-valuenow', height);
  }
  function applyHeight(height) {
    showHeight(height);
    if (height === block.height) return;
    block.height = height;
    commit();
    extend.scrollIntoView({ block: 'nearest' });
  }
  showHeight(block.height);

  extend.addEventListener('pointerdown', e => {
    if (drag || resize || e.button !== 0 || e.ctrlKey || e.shiftKey || e.metaKey) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    e.preventDefault();
    cursor.hidden = true;
    extend.focus({ preventScroll: true });
    if (e.isTrusted) extend.setPointerCapture(e.pointerId);
    resize = { id: e.pointerId, y: e.clientY, scale: WIDTH / rect.width, min: minPaperHeight(block) };
    extend.classList.add('resizing');
  });
  // 以按下时的比例换算指针位移，避免缩短纸张引起的自动回滚被重复算作拖动。
  function heightAt(e) {
    const dy = e.clientY - resize.y;
    return Math.max(resize.min, block.height + Math.round(dy * resize.scale));
  }
  extend.addEventListener('pointermove', e => {
    if (resize?.id === e.pointerId) showHeight(heightAt(e));
  });
  function endResize(height) {
    const { id } = resize;
    resize = null;
    extend.classList.remove('resizing');
    if (extend.hasPointerCapture(id)) extend.releasePointerCapture(id);
    applyHeight(height);
    svg.focus({ preventScroll: true });
  }
  extend.addEventListener('pointerup', e => {
    if (resize?.id === e.pointerId) endResize(heightAt(e));
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    extend.addEventListener(type, e => {
      if (resize?.id === e.pointerId) endResize(block.height);
    });
  }
  extend.addEventListener('keydown', e => {
    if (e.key === 'Escape' && resize) {
      e.preventDefault();
      endResize(block.height);
      return;
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    e.stopPropagation();
    if (!drag && !resize) {
      applyHeight(Math.max(minPaperHeight(block), block.height + (e.key === 'ArrowUp' ? -25 : 25)));
    }
  });

  function moveCursor(e) {
    if (resize || (drag && drag.id !== e.pointerId)) return;
    const erasing = drag ? drag.erase : tool === 'eraser' || (e.buttons & 32);
    if (!erasing || e.type === 'pointerleave' || e.type === 'pointercancel'
      || (e.type === 'pointerup' && e.pointerType === 'touch')) {
      cursor.hidden = true;
      return;
    }
    const r = svg.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    cursor.hidden = x < 0 || y < 0 || x > r.width || y > r.height;
    cursor.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
  }

  function updateTools() {
    for (const btn of tools.querySelectorAll('button')) {
      const action = btn.dataset.ink;
      if (action === 'back' || action === 'clear') btn.disabled = !block.strokes.length;
      else btn.setAttribute('aria-pressed', [tool, 'color-' + color, 'size-' + width].includes(action));
    }
  }
  updateTools();
  tools.addEventListener('click', e => {
    const btn = e.target.closest('button');
    if (!btn || drag || resize) return;
    cursor.hidden = true;
    const [action, value] = btn.dataset.ink.split('-');
    if (action === 'back' || action === 'clear') {
      block.strokes = action === 'back' ? block.strokes.slice(0, -1) : [];
      if (action === 'back') svg.lastElementChild.remove();
      else svg.replaceChildren();
      commit();
    } else {
      if (action === 'color') color = Number(value);
      if (action === 'size') width = Number(value);
      tool = action === 'eraser' ? 'eraser' : 'pen';
    }
    updateTools();
    svg.focus({ preventScroll: true });
  });

  function sample(e) {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const events = e.getCoalescedEvents?.();
    for (const pt of events?.length ? events : [e]) {
      const x = Math.round((pt.clientX - rect.left) * WIDTH / rect.width);
      const y = Math.round((pt.clientY - rect.top) * block.height / rect.height);
      if (x < 0 || x > WIDTH || y < 0 || y > block.height) {
        // 指针移出后结束这一笔，避免重新进入时横跨整张纸连线。
        finish(e);
        return;
      }
      if (drag.erase) drag.erase(x, y, ERASER_RADIUS * WIDTH / rect.width);
      else {
        const { points, pressures } = drag.stroke;
        const same = points.at(-2) === x && points.at(-1) === y;
        if (!same) points.push(x, y);
        if (pressures) {
          // 抬笔事件常把压力重置为 0，沿用最后一次有效采样，避免笔尾突变。
          const force = e.type === 'pointerup' ? pressures.at(-1)
            : Math.round(Math.min(1, Math.max(0, pt.pressure)) * 1000);
          if (same) pressures[pressures.length - 1] = force;
          else pressures.push(force);
        }
      }
    }
    if (!drag.erase && drag.stroke.points.length) {
      if (!drag.path) {
        svg.insertAdjacentHTML('beforeend', strokeHtml(drag.stroke));
        drag.path = svg.lastElementChild;
      } else {
        const s = drag.stroke;
        drag.path.setAttribute('d', s.pressures ? pressurePath(s) : pathData(s.points));
      }
    }
  }

  svg.addEventListener('pointerdown', e => {
    if (drag || resize || e.shiftKey || e.ctrlKey || e.metaKey || (e.button !== 0 && e.button !== 5)) return;
    e.preventDefault();
    window.getSelection()?.removeAllRanges();
    svg.focus({ preventScroll: true });
    if (e.isTrusted) svg.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, stroke: { color, width, points: [] } };
    if (tool === 'eraser' || e.button === 5 || (e.buttons & 32)) drag.erase = makeEraser(svg);
    else if (e.pointerType === 'pen') drag.stroke.pressures = [];
    moveCursor(e);
    sample(e);
  });
  svg.addEventListener('pointerenter', moveCursor);
  svg.addEventListener('pointerleave', moveCursor);
  svg.addEventListener('pointermove', e => {
    moveCursor(e);
    if (drag?.id === e.pointerId) sample(e);
  });
  // 一次落笔只写回一次，取消或丢失捕获时保留已经画出的部分。
  function finish(e) {
    if (drag?.id !== e.pointerId) return;
    if (e.type === 'lostpointercapture') cursor.hidden = true;
    const before = block.strokes.length;
    if (drag.erase) {
      const paths = [...svg.children];
      block.strokes = block.strokes.filter((_, i) => paths[i].style.display !== 'none');
      for (const path of paths) if (path.style.display === 'none') path.remove();
    } else if (drag.path) block.strokes = [...block.strokes, drag.stroke];
    drag = null;
    if (block.strokes.length !== before) {
      updateTools();
      commit();
    }
  }
  svg.addEventListener('pointerup', e => {
    if (drag?.id !== e.pointerId) return;
    sample(e);
    finish(e);
    moveCursor(e);
  });
  svg.addEventListener('pointercancel', e => {
    moveCursor(e);
    finish(e);
  });
  svg.addEventListener('lostpointercapture', finish);
}
