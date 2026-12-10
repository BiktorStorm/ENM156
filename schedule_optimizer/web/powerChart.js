"use strict";

// Power chart drawn on an HTML canvas, the browser twin of powerChart.py. #
//
// One rectangle per quarter: the area forecast is the base and every
// process is stacked on top of it. Hovering shows a crosshair with time,
// power and the process under the mouse.
//
// Every block is one machine step of a run of a process (block.groupId is
// the run, block.processName its name). Selecting a block selects its whole
// run: all its steps get an outline.
//
// Mouse:
//   click empty space   -> onClick(quarter)
//   click a process     -> onSelect(groupId)
//   drag a step         -> onMove(blockId, newStartIndex), snapped to quarters
//   right-click a step  -> onMenu(block, clientX, clientY), the app shows a menu
//   drop a process from the list (HTML drag and drop)
//                       -> onDropHover(quarter or null) while over the chart,
//                          onDrop(quarter) when it is let go
// After every repaint onDrawn(anchor) gets the top right corner {x, y} of the
// selected run (null while nothing is selected or something is moving), where
// the app puts its remove button.
//
// Moving things glide: a dragged step and the preview of a process held over
// the chart ease to the quarter they snap to instead of jumping, and a small
// time chip at the top of the plot says where they would start.
//
// A dragged process only snaps to valid starts (block.allowedStarts: inside
// the working hours, by the deadline, after its dependencies and while the
// machine is free); the time its dependencies rule out is shaded. The
// selected process gets arrows from the processes it waits for and a dashed
// "Due" line at its deadline.
//
// With prices for the day a line shows the price per kWh on the right axis.
//
// Optimisation proposal: ghosts are the processes the proposal would move,
// drawn as dashed outlines at their proposed position. Those processes are
// stacked last so the ghosts sit on the same base (area + processes that
// stay) and the top of a ghost is the proposed total load.

const QUARTERS_PER_DAY = 96;
const CHART_FONT = `12px ${FONT_FAMILY}`;
const CHART_FONT_BOLD = `600 12px ${FONT_FAMILY}`;
const TOOLTIP_LINE = 16;
const PRICE_AXIS = 58;         // room for the price axis on the right

function quarterToLabel(index) {
  const minutes = index * 15;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:` +
         `${String(minutes % 60).padStart(2, "0")}`;
}

/** Mixes color towards base. amount=0 -> color, amount=1 -> base. */
function blend(color, amount, base = "#ffffff") {
  const parse = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const b = parse(base);
  return "#" + parse(color).map((v, i) =>
    Math.round(v + (b[i] - v) * amount).toString(16).padStart(2, "0")).join("");
}

function niceStep(maxValue, targetTicks = 6) {
  const raw = maxValue / targetTicks;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  for (const multiple of [1, 2, 2.5, 5, 10]) {
    if (multiple * magnitude >= raw) return multiple * magnitude;
  }
  return 10 * magnitude;
}

/** Like Python's f"{value:g}": 40 -> "40", 12.5 -> "12.5". */
function formatG(value) {
  return String(Number(Number(value).toPrecision(6)));
}

/** "12.35 SEK", or "12 346 SEK" from 1 000 up, like formatCost in GUI.py. */
function formatCost(amount, currency) {
  if (Math.abs(amount) >= 1000) {
    const rounded = Math.round(amount);
    return `${String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, " ")} ${currency}`;
  }
  return `${amount.toFixed(2)} ${currency}`;
}

/** Dark or light text, whichever reads better on the colour. */
function textOn(color) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16) / 255);
  return 0.299 * r + 0.587 * g + 0.114 * b > 0.62 ? "#172033" : "#ffffff";
}

class PowerChart {

  static MARGIN = { left: 64, right: 16, top: 44, bottom: 34 };

  static breaksARule(block) {
    return Boolean(block.outsideHours || block.lateForDeadline ||
                   (block.overlapsWith && block.overlapsWith.length));
  }

  constructor(canvas, handlers = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.handlers = handlers;
    this.c = { ...LIGHT };

    this.rows = [];
    this.blocks = [];
    this.maxCap = null;
    this.previews = [];         // blocks of a process about to be added
    this.colorFor = () => "#2f6fde";
    this.hours = null;
    this.ghosts = [];
    this.currency = "SEK";
    this.hasPrices = false;
    this.priceMax = 1;
    this.priceStep = 1;

    this.selectedId = null;     // groupId of the selected process
    this.hoverId = null;        // id of the block under the mouse
    this.hoverQuarter = null;
    this.mouse = null;          // {x, y} while the mouse is over the chart
    this.drag = null;           // state while a process is dragged
    this.pendingMove = null;    // a dropped process, until the server answers
    this.slide = null;          // {key, x}: where a moving thing is drawn, see moving()
    this.previewFade = 0;       // 0..1, the preview fades in

    // segments[quarter] = [[bottomKW, topKW, block], ...] for processes,
    // ghostSegments the same for the optimisation proposal
    this.segments = [];
    this.ghostSegments = [];
    this.previewSegments = [];
    this.dropQuarter = null;    // quarter a process from the list is held over
    this.stackTop = [];
    this.yMax = 1;
    this.step = 1;

    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.frame = 0;

    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    canvas.addEventListener("mousemove", e => this.handleMotion(e));
    canvas.addEventListener("mouseleave", () => this.handleLeave());
    canvas.addEventListener("mousedown", e => this.handlePress(e));
    canvas.addEventListener("contextmenu", e => this.handleRightClick(e));
    // On the window, so a drag keeps working outside the chart
    window.addEventListener("mousemove", e => this.handleDrag(e));
    window.addEventListener("mouseup", () => this.handleRelease());
    // A process dragged in from the process list
    canvas.addEventListener("dragover", e => this.handleDropHover(e));
    canvas.addEventListener("dragleave", () => this.handleDropLeave());
    canvas.addEventListener("drop", e => this.handleDrop(e));
  }

  // ------------------------------ Data ------------------------------ //

  /** rows: combined profile, blocks: process blocks,
   *  previews: [{name, kW, startIndex, endIndex}, ...] of a process about
   *      to be added, may be empty,
   *  hours: working hours from GUIinstance.getWorkingHours() or null,
   *  ghosts: blocks of the optimisation proposal (same ids as blocks),
   *  currency: of the prices in rows (row.priceKWh). */
  setData({ rows, blocks, maxCap, previews, colorFor, hours, ghosts, currency }) {
    Object.assign(this, { rows, blocks, maxCap, colorFor, hours });
    this.previews = previews || [];
    this.currency = currency || "SEK";
    this.ghosts = [...(ghosts || [])].sort((a, b) => a.startIndex - b.startIndex);
    this.drag = null;
    this.pendingMove = null;
    if (!blocks.some(b => b.groupId === this.selectedId)) this.selectedId = null;
    if (!blocks.some(b => b.id === this.hoverId)) this.hoverId = null;
    this.layout();
    this.requestDraw();
  }

  /** Shows (or with [] hides) the blocks of a process about to be added. */
  setPreviews(previews) {
    if (!this.previews.length) this.previewFade = 0;
    this.previews = previews || [];
    this.layout();
    this.requestDraw();
  }

  setTheme(colors) {
    this.c = { ...colors };
    this.requestDraw();
  }

  /** Selects a named process (groupId), null for none. */
  setSelected(groupId) {
    if (groupId !== this.selectedId) {
      this.selectedId = groupId;
      this.requestDraw();
    }
  }

  selectedBlocks() {
    if (this.selectedId === null) return [];
    return this.displayBlocks().filter(b => b.groupId === this.selectedId);
  }

  /** The blocks to draw, with a dragged (or just dropped) one at its new position. */
  displayBlocks() {
    const moving = this.drag ? { id: this.drag.id, start: this.drag.newStart } : this.pendingMove;
    if (!moving) return this.blocks;
    return this.blocks.map(block => {
      if (block.id !== moving.id) return block;
      const end = moving.start + block.endIndex - block.startIndex;
      return { ...block, startIndex: moving.start, endIndex: end,
               startTime: quarterToLabel(moving.start), endTime: quarterToLabel(end) };
    }).sort((a, b) => a.startIndex - b.startIndex);
  }

  blockById(blockId) {
    return this.displayBlocks().find(b => b.id === blockId) || null;
  }

  /** Stacks the processes on the area forecast and picks the kW scale. */
  layout() {
    const rows = this.rows;
    const stackTop = rows.map(row => row.areaKW);
    this.segments = rows.map(() => []);
    const ghostIds = new Set(this.ghosts.map(g => g.id));
    const shown = this.displayBlocks();
    // Processes that stay first, processes the proposal moves last
    const ordered = [...shown.filter(b => !ghostIds.has(b.id)),
                     ...shown.filter(b => ghostIds.has(b.id))];
    let ghostBase = null;
    for (const block of ordered) {
      if (ghostBase === null && ghostIds.has(block.id)) ghostBase = [...stackTop];
      for (let q = block.startIndex; q < Math.min(block.endIndex, rows.length); q++) {
        this.segments[q].push([stackTop[q], stackTop[q] + block.kW, block]);
        stackTop[q] += block.kW;
      }
    }

    const ghostTop = [...(ghostBase || stackTop)];
    this.ghostSegments = rows.map(() => []);
    for (const ghost of this.ghosts) {
      for (let q = ghost.startIndex; q < Math.min(ghost.endIndex, rows.length); q++) {
        this.ghostSegments[q].push([ghostTop[q], ghostTop[q] + ghost.kW, ghost]);
        ghostTop[q] += ghost.kW;
      }
    }

    const previewTop = [...stackTop];
    this.previewSegments = rows.map(() => []);
    for (const preview of this.previews) {
      for (let q = preview.startIndex; q < Math.min(preview.endIndex, rows.length); q++) {
        this.previewSegments[q].push([previewTop[q], previewTop[q] + preview.kW, preview]);
        previewTop[q] += preview.kW;
      }
    }
    this.stackTop = stackTop;
    if (!rows.length) return;
    const highest = Math.max(...previewTop, ...ghostTop, this.maxCap || 0);
    this.step = niceStep(highest * 1.1 || 1);
    this.yMax = Math.ceil(highest * 1.1 / this.step) * this.step || this.step;

    // Price axis on the right, from 0 (or the lowest price if negative)
    const prices = rows.map(r => r.priceKWh).filter(p => p !== null && p !== undefined);
    this.hasPrices = prices.length === rows.length;
    if (this.hasPrices) {
      const top = Math.max(...prices, 0.01);
      this.priceStep = niceStep(top * 1.1, 5);
      this.priceMax = Math.ceil(top * 1.1 / this.priceStep) * this.priceStep;
      this.priceMin = Math.min(0, Math.floor(Math.min(...prices) / this.priceStep) * this.priceStep);
    }
  }

  // -------------------------- Coordinates --------------------------- //

  plotBox() {
    const m = PowerChart.MARGIN;
    const right = this.hasPrices ? PRICE_AXIS : m.right;
    return [m.left, m.top, this.width - right, this.height - m.bottom];
  }

  yOfPrice(price) {
    const [, top, , bottom] = this.plotBox();
    return bottom - (bottom - top) * (price - this.priceMin) / (this.priceMax - this.priceMin);
  }

  xOf(quarter) {
    const [left, , right] = this.plotBox();
    return left + (right - left) * quarter / QUARTERS_PER_DAY;
  }

  yOf(kW) {
    const [, top, , bottom] = this.plotBox();
    return bottom - (bottom - top) * kW / this.yMax;
  }

  quarterAt(x) {
    const [left, , right] = this.plotBox();
    if (!(left <= x && x < right)) return null;
    return Math.min(Math.floor((x - left) / (right - left) * QUARTERS_PER_DAY),
                    QUARTERS_PER_DAY - 1);
  }

  kWAt(y) {
    const [, top, , bottom] = this.plotBox();
    return (bottom - y) / (bottom - top) * this.yMax;
  }

  point(event) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  // ----------------------------- Drawing ----------------------------- //

  resize() {
    const box = this.canvas.parentElement.getBoundingClientRect();
    this.width = Math.floor(box.width);
    this.height = Math.floor(box.height);
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    this.draw();   // a resized canvas is blank, draw at once
  }

  /** At most one repaint per animation frame, however many events come in. */
  requestDraw() {
    if (!this.frame) {
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.draw();
      });
    }
  }

  draw() {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    const [left, top, right, bottom] = this.plotBox();
    if (right - left < 50 || bottom - top < 50) return;
    if (!this.rows.length) {
      this.text("No data", (left + right) / 2, (top + bottom) / 2,
                { color: this.c.muted, align: "center" });
      return;
    }
    const moving = this.moving();
    this.offset = moving ? this.slideOffset(moving) : 0;
    this.movingBlockId = moving ? moving.blockId : null;
    this.drawClosedTime(top, bottom);
    this.drawBlockedTime(top, bottom);
    this.drawOverCapacity(top, bottom);
    this.drawGrid(left, right);
    this.drawBars();
    this.drawLabels();
    this.drawOutlines();
    this.drawGhosts();
    this.drawPreview();
    this.drawPrice(right);
    this.drawDeadline(top, bottom);
    this.drawDependencyArrows();
    this.drawCapacity(left, right);
    this.drawXAxis(bottom);
    this.drawLegend(left, top);
    this.drawCursor();
    if (moving) this.drawTimeChip(moving, top, bottom);
    this.advanceSlide(moving);
    if (this.handlers.onDrawn) this.handlers.onDrawn(moving ? null : this.selectionAnchor());
  }

  // ------------------------- Gliding moves -------------------------- //
  // What moves (a dragged step, a step waiting for the server, the
  // preview of a process held over the chart) is drawn at slide.x and
  // eases a bit closer to where it snaps every frame.

  /** {key, quarter, end, blockId, note} of what is moving, or null. */
  moving() {
    const move = this.drag ? { id: this.drag.id, start: this.drag.newStart } : this.pendingMove;
    if (move) {
      const block = this.blockById(move.id);
      if (!block) return null;
      return { key: `block${move.id}`, quarter: move.start, end: block.endIndex,
               blockId: move.id, note: this.drag ? this.dragNote() : "" };
    }
    if (this.previews.length) {
      return { key: "preview", quarter: Math.min(...this.previews.map(p => p.startIndex)),
               end: Math.max(...this.previews.map(p => p.endIndex)), blockId: null, note: "" };
    }
    return null;
  }

  /** How far (px) from its snapped place the moving thing is drawn now. */
  slideOffset(moving) {
    const target = this.xOf(moving.quarter);
    if (!this.slide || this.slide.key !== moving.key) this.slide = { key: moving.key, x: target };
    return this.slide.x - target;
  }

  advanceSlide(moving) {
    if (!moving) {
      this.slide = null;
      return;
    }
    const target = this.xOf(moving.quarter);
    const gap = target - this.slide.x;
    let busy = false;
    if (Math.abs(gap) > 0.5) {
      this.slide.x += gap * 0.35;
      busy = true;
    } else {
      this.slide.x = target;
    }
    if (moving.key === "preview" && this.previewFade < 1) {
      this.previewFade = Math.min(1, this.previewFade + 0.2);
      busy = true;
    }
    if (busy) this.requestDraw();
  }

  /** Runs draw(fn) shifted by the slide when blockId is the moving step. */
  shifted(blockId, fn) {
    if (blockId === null || blockId !== this.movingBlockId || !this.offset) {
      fn();
      return;
    }
    this.ctx.save();
    this.ctx.translate(this.offset, 0);
    fn();
    this.ctx.restore();
  }

  /** A small chip at the top of the plot with where the moving thing would run. */
  drawTimeChip(moving, top, bottom) {
    const ctx = this.ctx;
    const x = this.xOf(moving.quarter) + this.offset;
    ctx.save();
    ctx.globalAlpha = 0.5;
    this.line(x, top, x, bottom, this.c.accent, 1);
    ctx.restore();
    const label = `${quarterToLabel(moving.quarter)}–${quarterToLabel(moving.end)}` +
                  (moving.note ? `  ·  ${moving.note}` : "");
    const width = this.textWidth(label, CHART_FONT_BOLD) + 14;
    const [left, , right] = this.plotBox();
    const cx = Math.min(Math.max(x - width / 2, left), right - width);
    ctx.fillStyle = this.c.accent;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(cx, top + 4, width, 20, 10);
    else ctx.rect(cx, top + 4, width, 20);
    ctx.fill();
    this.text(label, cx + width / 2, top + 14,
              { color: this.c.onAccent || "#ffffff", align: "center", font: CHART_FONT_BOLD });
  }

  /** Top right corner of the tallest part of the selected run, null if
   *  none is in view. */
  selectionAnchor() {
    if (this.selectedId === null) return null;
    let x = null, high = -Infinity;
    this.segments.forEach((list, q) => {
      for (const [, top, block] of list) {
        if (block.groupId !== this.selectedId || top < high) continue;
        high = top;
        x = this.xOf(q + 1);
      }
    });
    return x === null ? null : { x, y: this.yOf(high) };
  }

  text(value, x, y, { color = this.c.text, align = "left", baseline = "middle",
                      font = CHART_FONT } = {}) {
    const ctx = this.ctx;
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    ctx.fillText(value, x, y);
    return ctx.measureText(value).width;
  }

  textWidth(value, font = CHART_FONT) {
    this.ctx.font = font;
    return this.ctx.measureText(value).width;
  }

  line(x0, y0, x1, y1, color, width = 1, dash = []) {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  bar(quarter, lowKW, highKW, color) {
    // 1 px gap between quarters keeps the rectangles readable
    const x0 = this.xOf(quarter) + 0.5;
    const x1 = this.xOf(quarter + 1) - 0.5;
    const y0 = this.yOf(highKW);
    this.ctx.fillStyle = color;
    this.ctx.fillRect(x0, y0, x1 - x0, this.yOf(lowKW) - y0);
  }

  isWorking(quarter) {
    const h = this.hours;
    if (!h) return true;
    if (!(h.startIndex <= quarter && quarter < h.endIndex)) return false;
    return !(h.lunchStartIndex !== null &&
             h.lunchStartIndex <= quarter && quarter < h.lunchEndIndex);
  }

  /** [start, end, label] for every stretch of non-working time. */
  closedRanges() {
    const h = this.hours;
    if (!h) return [];
    const ranges = [[0, h.startIndex, "Closed"], [h.endIndex, QUARTERS_PER_DAY, "Closed"]];
    if (h.lunchStartIndex !== null) ranges.push([h.lunchStartIndex, h.lunchEndIndex, "Lunch"]);
    return ranges.filter(([start, end]) => end > start);
  }

  drawClosedTime(top, bottom) {
    for (const [start, end, label] of this.closedRanges()) {
      const x0 = this.xOf(start), x1 = this.xOf(end);
      this.ctx.fillStyle = this.c.closed;
      this.ctx.fillRect(x0, top, x1 - x0, bottom - top);
      // Only label a stretch that is wide enough for it
      if (this.textWidth(label) <= x1 - x0 - 4) {
        this.text(label, (x0 + x1) / 2, top + 4,
                  { color: this.c.muted, align: "center", baseline: "top" });
      }
    }
  }

  /** While dragging, shade the time the dependencies do not allow. */
  drawBlockedTime(top, bottom) {
    if (!this.drag) return;
    const allowedFrom = this.drag.minStart;
    const allowedTo = this.drag.maxStart + this.drag.duration;
    for (const [start, end] of [[0, allowedFrom], [allowedTo, QUARTERS_PER_DAY]]) {
      if (end > start) {
        this.ctx.fillStyle = this.c.blocked;
        this.ctx.fillRect(this.xOf(start), top, this.xOf(end) - this.xOf(start), bottom - top);
      }
    }
  }

  drawOverCapacity(top, bottom) {
    this.ctx.fillStyle = this.c.overCap;
    for (const row of this.rows) {
      if (row.overCapacity) {
        const x0 = this.xOf(row.index);
        this.ctx.fillRect(x0, top, this.xOf(row.index + 1) - x0, bottom - top);
      }
    }
  }

  drawGrid(left, right) {
    for (let i = 0; i * this.step <= this.yMax + 1e-9; i++) {
      const value = Number((i * this.step).toPrecision(12));
      const y = Math.round(this.yOf(value)) + 0.5;
      this.line(left, y, right, y, value ? this.c.grid : this.c.border);
      this.text(`${formatG(value)} kW`, left - 8, y, { color: this.c.muted, align: "right" });
    }
  }

  drawBars() {
    for (const row of this.rows) this.bar(row.index, 0, row.areaKW, this.c.area);
    this.segments.forEach((segments, q) => {
      for (const [low, high, block] of segments) {
        this.shifted(block.id, () => this.bar(q, low, high, this.colorFor(block.machine)));
      }
    });
  }

  /** [[quarter, lowKW, highKW], ...] of everything in segments that matches. */
  spans(segments, matches) {
    const found = [];
    segments.forEach((list, q) => {
      for (const [low, high, item] of list) if (matches(item)) found.push([q, low, high]);
    });
    return found;
  }

  /** A path around a process that follows the stack quarter by quarter. */
  stackPath(spans, inset) {
    const top = [], bottom = [];
    const first = spans[0][0], last = spans[spans.length - 1][0];
    for (const [q, low, high] of spans) {
      const x0 = this.xOf(q) + (q === first ? inset : 0);
      const x1 = this.xOf(q + 1) - (q === last ? inset : 0);
      top.push([x0, this.yOf(high) + inset], [x1, this.yOf(high) + inset]);
      bottom.unshift([x1, this.yOf(low) - inset], [x0, this.yOf(low) - inset]);
    }
    const ctx = this.ctx;
    ctx.beginPath();
    [...top, ...bottom].forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
  }

  /** Steps that break a rule get a red outline, the hovered process a light
   *  one, the selected process and the steps it waits for a dark one. */
  drawOutlines() {
    const styles = new Map();
    for (const block of this.blocks) {
      if (PowerChart.breaksARule(block)) styles.set(block.id, [this.c.danger, 2]);
    }
    const hovered = this.hoverId !== null ? this.blockById(this.hoverId) : null;
    if (hovered) {
      for (const block of this.blocks) {
        const same = hovered.groupId === null ? block.id === hovered.id
                                              : block.groupId === hovered.groupId;
        if (same) styles.set(block.id, [this.c.muted, 1]);
      }
    }
    const selected = this.selectedBlocks();
    const own = new Set(selected.map(b => b.id));
    for (const block of selected) {
      for (const depId of block.dependsOn || []) {
        if (!own.has(depId)) styles.set(depId, [this.c.text, 1]);
      }
    }
    for (const id of own) styles.set(id, [this.c.text, 2]);
    const ctx = this.ctx;
    ctx.lineJoin = "round";
    for (const [blockId, [color, width]] of styles) {
      const spans = this.spans(this.segments, block => block.id === blockId);
      if (!spans.length) continue;
      this.shifted(blockId, () => {
        this.stackPath(spans, width / 2);
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.stroke();
      });
    }
  }

  /** A darker (light theme) or lighter (dark theme) shade, visible both on
   *  the background and on the solid block. */
  ghostColor(color) {
    return blend(color, 0.35, this.c.ghostBase);
  }

  drawGhosts() {
    const ctx = this.ctx;
    for (const ghost of this.ghosts) {
      const spans = this.spans(this.ghostSegments, item => item === ghost);
      if (!spans.length) continue;
      this.stackPath(spans, 1);
      ctx.setLineDash([5, 3]);
      ctx.strokeStyle = this.ghostColor(this.colorFor(ghost.machine));
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  /** A process held over the chart: its steps as soft shapes on the stack. */
  drawPreview() {
    if (!this.previews.length) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(this.offset, 0);
    ctx.lineJoin = "round";
    for (const preview of this.previews) {
      const spans = this.spans(this.previewSegments, item => item === preview);
      if (!spans.length) continue;
      const color = this.colorFor(preview.name);
      this.stackPath(spans, 0.75);
      ctx.globalAlpha = 0.45 * this.previewFade;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = this.previewFade;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();
  }

  /** The process name inside each step, where there is room for it. */
  drawLabels() {
    const ctx = this.ctx;
    ctx.font = CHART_FONT_BOLD;
    const quarterWidth = this.xOf(1) - this.xOf(0);
    for (const block of this.displayBlocks()) {
      const labels = block.stepCount > 1
        ? [`${block.processName} · ${block.machine}`, block.processName]
        : [block.processName];
      const width = this.xOf(block.endIndex) - this.xOf(block.startIndex) - 6;
      const text = labels.find(label => ctx.measureText(label).width <= width);
      if (!text) continue;
      // Only the quarters under the text have to be tall enough
      const middle = (block.startIndex + block.endIndex) / 2;
      const half = (ctx.measureText(text).width / quarterWidth) / 2 + 0.5;
      let top = -Infinity, bottom = Infinity;
      for (let q = Math.floor(middle - half); q < Math.ceil(middle + half); q++) {
        for (const [lowKW, highKW, b] of this.segments[q] || []) {
          if (b.id === block.id) {
            top = Math.max(top, this.yOf(highKW));
            bottom = Math.min(bottom, this.yOf(lowKW));
          }
        }
      }
      if (bottom - top < 15) continue;
      this.shifted(block.id, () => this.text(text, this.xOf(middle), (top + bottom) / 2,
        { color: textOn(this.colorFor(block.machine)), align: "center", font: CHART_FONT_BOLD }));
    }
  }

  /** The price per kWh as a step line on its own axis on the right. */
  drawPrice(right) {
    if (!this.hasPrices) return;
    const ctx = this.ctx;
    // As many decimals as the step needs (0.25 -> 2), but at least one
    const stepText = formatG(this.priceStep);
    const decimals = Math.max(1, stepText.includes(".") ? stepText.split(".")[1].length : 0);
    for (let i = 0; this.priceMin + i * this.priceStep <= this.priceMax + 1e-9; i++) {
      const value = Number((this.priceMin + i * this.priceStep).toPrecision(12));
      this.text(value.toFixed(decimals), right + 8,
                this.yOfPrice(value), { color: this.c.price });
    }
    this.text(`${this.currency}/kWh`, right + 8, PowerChart.MARGIN.top - 8,
              { color: this.c.price, baseline: "bottom" });
    ctx.beginPath();
    this.rows.forEach((row, q) => {
      const y = this.yOfPrice(row.priceKWh);
      if (q === 0) ctx.moveTo(this.xOf(0), y);
      else ctx.lineTo(this.xOf(q), y);
      ctx.lineTo(this.xOf(q + 1), y);
    });
    ctx.strokeStyle = this.c.price;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  /** Dashed line at the deadline of the selected (or dragged) process. */
  drawDeadline(top, bottom) {
    const block = this.drag ? this.blockById(this.drag.id) : this.selectedBlocks()[0];
    if (!block || block.deadlineIndex === null || block.deadlineIndex === undefined) return;
    const x = this.xOf(block.deadlineIndex);
    this.line(x, top, x, bottom, this.c.danger, 1.5, [6, 4]);
    this.text(`Due ${quarterToLabel(block.deadlineIndex)}`, x - 4, top + 22,
              { color: this.c.danger, align: "right", baseline: "top", font: CHART_FONT_BOLD });
  }

  /** Top (kW) of a process in a given quarter of the stack. */
  blockTop(blockId, quarter) {
    for (const [, high, block] of this.segments[quarter] || []) {
      if (block.id === blockId) return high;
    }
    return 0;
  }

  /** Arrows from the end of each dependency to the steps of the selected
   *  process (also between its own steps when they have an order, unless
   *  one step starts right where the other ends). */
  drawDependencyArrows() {
    for (const selected of this.selectedBlocks()) this.drawArrowsTo(selected);
  }

  drawArrowsTo(selected) {
    const [, top] = this.plotBox();
    const ctx = this.ctx;
    for (const depId of selected.dependsOn || []) {
      const dep = this.blockById(depId);
      if (!dep) continue;
      const sameProcess = dep.groupId !== null && dep.groupId === selected.groupId;
      if (sameProcess && selected.startIndex === dep.endIndex) continue;
      const x0 = this.xOf(dep.endIndex) - 2;
      const y0 = this.yOf(this.blockTop(depId, dep.endIndex - 1));
      const x1 = this.xOf(selected.startIndex) + 2;
      const y1 = this.yOf(this.blockTop(selected.id, selected.startIndex));
      const lift = Math.max(18, Math.abs(x1 - x0) * 0.25);
      const xm = (x0 + x1) / 2;
      const ym = Math.max(Math.min(y0, y1) - lift, top - 10);
      const color = selected.startIndex >= dep.endIndex ? this.c.text : this.c.danger;

      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.quadraticCurveTo(xm, ym, x1, y1);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // Arrow head along the end of the curve
      const angle = Math.atan2(y1 - ym, x1 - xm);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1 - 9 * Math.cos(angle - 0.4), y1 - 9 * Math.sin(angle - 0.4));
      ctx.lineTo(x1 - 9 * Math.cos(angle + 0.4), y1 - 9 * Math.sin(angle + 0.4));
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.fill();
    }
  }

  drawCapacity(left, right) {
    if (this.maxCap === null || this.maxCap === undefined) return;
    const y = this.yOf(this.maxCap);
    this.line(left, y, right, y, this.c.danger, 1.5, [6, 4]);
    this.text(`Max ${formatG(this.maxCap)} kW`, right, y - 4,
              { color: this.c.danger, align: "right", baseline: "bottom", font: CHART_FONT_BOLD });
  }

  drawXAxis(bottom) {
    for (let hour = 0; hour <= 24; hour++) {
      const x = Math.round(this.xOf(hour * 4)) + 0.5;
      const major = hour % 2 === 0;
      this.line(x, bottom, x, bottom + (major ? 6 : 3), this.c.muted);
      if (major) {
        this.text(`${String(hour).padStart(2, "0")}:00`, x, bottom + 8,
                  { color: this.c.muted, align: "center", baseline: "top" });
      }
    }
  }

  drawLegend(left, top) {
    const items = [["Area forecast", this.c.area]];
    if (this.closedRanges().length) items.push(["Closed", this.c.closed]);
    const seen = new Set();
    for (const block of this.blocks) {
      if (!seen.has(block.machine)) {
        seen.add(block.machine);
        items.push([block.machine, this.colorFor(block.machine)]);
      }
    }
    if (this.ghosts.length) items.push(["Proposed", null]);
    if (this.hasPrices) items.push(["Price", "line"]);

    const ctx = this.ctx;
    let x = left;
    const y = top - 24;
    for (const [label, color] of items) {
      if (color === "line") {   // the price line
        this.line(x, y, x + 12, y, this.c.price, 2);
      } else if (color === null) {   // ghost: dashed outline, no fill
        ctx.setLineDash([3, 2]);
        ctx.strokeStyle = this.c.text;
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 1, y - 5, 10, 10);
        ctx.setLineDash([]);
      } else {
        ctx.fillStyle = color;
        ctx.fillRect(x, y - 6, 12, 12);
        if (color === this.c.closed) {   // hard to see on the card otherwise
          ctx.strokeStyle = this.c.border;
          ctx.lineWidth = 1;
          ctx.strokeRect(x + 0.5, y - 5.5, 11, 11);
        }
      }
      x += 18 + this.text(label, x + 18, y) + 18;
    }
  }

  // ------------------------------ Cursor ----------------------------- //

  blockAt(quarter, kW) {
    for (const [low, high, block] of this.segments[quarter] || []) {
      if (low <= kW && kW < high) return block;
    }
    return null;
  }

  ghostAt(quarter, kW) {
    for (const [low, high, ghost] of this.ghostSegments[quarter] || []) {
      if (low <= kW && kW < high) return ghost;
    }
    return null;
  }

  processAt(p) {
    const quarter = this.quarterAt(p.x);
    if (quarter === null || !this.rows.length) return null;
    return this.blockAt(quarter, this.kWAt(p.y));
  }

  /** Tooltip lines about the rules a process has to keep. */
  blockNotes(block) {
    const lines = [];
    if (block.deadline) lines.push(`Due by ${block.deadline}`);
    if (block.lateForDeadline) lines.push("Ends after its deadline");
    if (block.outsideHours) lines.push("Runs outside the working hours");
    else if (block.pastHours) lines.push("Runs past the working hours (allowed for this machine)");
    for (const otherId of block.overlapsWith || []) {
      lines.push(`Runs at the same time as #${otherId + 1} on the same machine`);
    }
    const deps = (block.dependsOn || []).map(d => this.blockById(d)).filter(Boolean);
    if (deps.length) {
      lines.push("After " + deps.map(d => d.groupId === block.groupId
        ? d.machine : `${d.processName} (${d.machine})`).join(", "));
    }
    return lines;
  }

  setCursorShape(shape) {
    if (this.canvas.style.cursor !== shape) this.canvas.style.cursor = shape;
  }

  handleMotion(event) {
    if (this.drag) return;   // handleDrag takes care of it
    this.mouse = this.point(event);
    const { x, y } = this.mouse;
    const [, top, , bottom] = this.plotBox();
    const quarter = this.quarterAt(x);
    if (quarter === null || !this.rows.length || !(top <= y && y <= bottom)) {
      this.handleLeave(false);
      return;
    }
    const kW = this.kWAt(y);
    const hovered = this.blockAt(quarter, kW);
    this.hoverId = hovered ? hovered.id : null;
    this.setCursorShape(hovered || this.ghostAt(quarter, kW) ? "pointer" : "crosshair");
    if (quarter !== this.hoverQuarter) {
      this.hoverQuarter = quarter;
      if (this.handlers.onHover) this.handlers.onHover(this.rows[quarter]);
    }
    this.requestDraw();
  }

  handleLeave(forgetMouse = true) {
    if (this.drag) return;
    if (forgetMouse) this.mouse = null;
    this.hoverId = null;
    this.setCursorShape("");
    if (this.hoverQuarter !== null) {
      this.hoverQuarter = null;
      if (this.handlers.onHover) this.handlers.onHover(null);
    }
    this.requestDraw();
  }

  drawCursor() {
    if (this.drag || this.previews.length) return;   // the time chip says it all
    if (!this.mouse || this.hoverQuarter === null) return;
    const { x: ex, y: ey } = this.mouse;
    const quarter = this.hoverQuarter;
    const [left, top, right, bottom] = this.plotBox();
    const kW = this.kWAt(ey);
    const x = this.xOf(quarter + 0.5);
    this.line(x, top, x, bottom, this.c.text, 1, [2, 3]);
    this.line(left, ey, right, ey, this.c.text, 1, [2, 3]);

    const lines = [`${quarterToLabel(quarter)}–${quarterToLabel(quarter + 1)}   ${kW.toFixed(1)} kW`];
    const row = this.rows[quarter];
    if (this.hasPrices) {
      lines.push(`Price ${row.priceKWh.toFixed(2)} ${this.currency}/kWh ` +
                 `(spot ${row.spotKWh.toFixed(2)})`);
    }
    if (!this.isWorking(quarter)) lines.push("Outside working hours");
    const hovered = this.blockAt(quarter, kW);
    const ghost = this.ghostAt(quarter, kW);
    if (hovered) {
      const step = hovered.stepCount > 1 ? ` (step ${hovered.step + 1}/${hovered.stepCount})` : "";
      lines.push(`${hovered.processName}${step}  ·  ${hovered.machine}  ·  ` +
                 `${formatG(hovered.kW)} kW  ·  ${hovered.startTime}–${hovered.endTime}`);
      if (hovered.cost !== null && hovered.cost !== undefined) {
        lines.push(`Costs ${formatCost(hovered.cost, this.currency)} ` +
                   `(energy ${formatCost(hovered.energyCost, this.currency)}, ` +
                   `power fee ${formatCost(hovered.powerCost, this.currency)})`);
      }
      lines.push(...this.blockNotes(hovered));
      const proposed = this.ghosts.find(g => g.id === hovered.id);
      if (proposed && proposed !== ghost) {
        lines.push(`Proposed: move to ${proposed.startTime}–${proposed.endTime}`);
      }
    } else if (kW <= this.rows[quarter].areaKW) {
      lines.push(`Area forecast  ·  ${this.rows[quarter].areaKW.toFixed(1)} kW`);
    }
    if (ghost) {
      lines.push(`Proposed: ${ghost.processName} (${ghost.machine})  ` +
                 `${ghost.fromStartTime}–${ghost.fromEndTime} → ${ghost.startTime}–${ghost.endTime}`);
    }
    this.drawTooltip(ex, ey, lines);
  }

  drawTooltip(x, y, lines) {
    const ctx = this.ctx;
    const textWidth = Math.max(...lines.map(line => this.textWidth(line)));
    const textHeight = lines.length * TOOLTIP_LINE;
    // Above and to the right of the mouse, flipped if it would leave the chart
    let tx = x + 14;
    let ty = y - 14 - textHeight;
    if (tx + textWidth + 8 > this.width) tx = x - 14 - textWidth;
    if (ty - 8 < 0) ty = y + 14;
    ctx.fillStyle = this.c.tooltipBg;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(tx - 8, ty - 5, textWidth + 16, textHeight + 10, 6);
    else ctx.rect(tx - 8, ty - 5, textWidth + 16, textHeight + 10);
    ctx.fill();
    lines.forEach((line, i) => this.text(line, tx, ty + i * TOOLTIP_LINE + 1,
                                         { color: this.c.tooltipFg, baseline: "top" }));
  }

  // -------------------------- Click and drag ------------------------- //

  handlePress(event) {
    // Control-click is a right-click on macOS, handled by handleRightClick
    if (event.button !== 0 || event.ctrlKey) return;
    event.preventDefault();   // no text selection while dragging
    const p = this.point(event);
    const block = this.processAt(p);
    if (!block) {
      this.drag = null;
      const quarter = this.quarterAt(p.x);
      const ghost = quarter !== null ? this.ghostAt(quarter, this.kWAt(p.y)) : null;
      if (ghost) {
        // A ghost cannot be dragged, clicking it selects its process
        this.setSelected(ghost.groupId);
        if (this.handlers.onSelect) this.handlers.onSelect(ghost.groupId);
      } else if (quarter !== null && this.handlers.onClick) {
        this.handlers.onClick(quarter);
      }
      return;
    }
    const duration = block.endIndex - block.startIndex;
    this.drag = {
      id: block.id,
      offset: this.quarterAt(p.x) - block.startIndex,
      duration,
      start: block.startIndex,
      newStart: block.startIndex,
      minStart: block.minStart ?? 0,
      maxStart: block.maxStart ?? QUARTERS_PER_DAY - duration,
      deadline: block.deadlineIndex ?? null,
      allowed: block.allowedStarts ?? null,
    };
    this.mouse = p;
    this.setSelected(block.groupId);
    this.setCursorShape("grabbing");
    this.requestDraw();
  }

  handleDrag(event) {
    if (!this.drag) return;
    const p = this.point(event);
    this.mouse = p;
    const [left, , right] = this.plotBox();
    const quarter = this.quarterAt(Math.min(Math.max(p.x, left), right - 1));
    const wanted = quarter - this.drag.offset;
    const allowed = this.drag.allowed;
    let newStart;
    if (allowed === null) {
      newStart = Math.min(Math.max(wanted, this.drag.minStart), this.drag.maxStart);
    } else if (allowed.length) {
      // Snap to the closest valid start, the earlier one on a tie
      newStart = allowed.reduce((best, s) => {
        const d = Math.abs(s - wanted), bestD = Math.abs(best - wanted);
        return d < bestD || (d === bestD && s < best) ? s : best;
      });
    } else {
      newStart = this.drag.start;
    }
    if (newStart !== this.drag.newStart) {
      this.drag.newStart = newStart;
      this.layout();
    }
    this.requestDraw();
  }

  /** Why a dragged step stops where it does, "" if nothing stops it. */
  dragNote() {
    const drag = this.drag;
    const end = drag.newStart + drag.duration;
    const lastStart = QUARTERS_PER_DAY - drag.duration;
    if (drag.newStart === drag.maxStart && drag.maxStart < lastStart &&
        drag.deadline !== null && end === drag.deadline) {
      return "deadline";
    }
    if ((drag.newStart === drag.minStart && drag.minStart > 0) ||
        (drag.newStart === drag.maxStart && drag.maxStart < lastStart)) {
      return "waits for others";
    }
    return "";
  }

  handleRelease() {
    if (!this.drag) return;
    const drag = this.drag;
    this.drag = null;
    this.setCursorShape("pointer");
    if (drag.newStart !== drag.start && this.handlers.onMove) {
      // Keep it where it was dropped until the server answers
      this.pendingMove = { id: drag.id, start: drag.newStart };
      this.layout();
      this.requestDraw();
      this.handlers.onMove(drag.id, drag.newStart);
    } else {
      this.layout();
      this.requestDraw();
      const block = this.blockById(drag.id);
      if (block && this.handlers.onSelect) this.handlers.onSelect(block.groupId);
    }
  }

  handleRightClick(event) {
    event.preventDefault();
    const block = this.processAt(this.point(event));
    if (!block) return;
    this.setSelected(block.groupId);
    if (this.handlers.onSelect) this.handlers.onSelect(block.groupId);
    if (this.handlers.onMenu) this.handlers.onMenu(block, event.clientX, event.clientY);
  }

  // ----------------------- Drop from the list ------------------------ //

  dropQuarterAt(event) {
    const [left, , right] = this.plotBox();
    const { x } = this.point(event);
    return this.rows.length ? this.quarterAt(Math.min(Math.max(x, left), right - 1)) : null;
  }

  handleDropHover(event) {
    if (!this.handlers.onDrop || !event.dataTransfer.types.includes("application/x-process")) return;
    event.preventDefault();   // allows the drop
    event.dataTransfer.dropEffect = "copy";   // the process stays in the list
    const quarter = this.dropQuarterAt(event);
    if (quarter !== this.dropQuarter) {
      this.dropQuarter = quarter;
      if (this.handlers.onDropHover) this.handlers.onDropHover(quarter);
      this.requestDraw();
    }
  }

  handleDropLeave() {
    if (this.dropQuarter === null || this.dropQuarter === undefined) return;
    this.dropQuarter = null;
    if (this.handlers.onDropHover) this.handlers.onDropHover(null);
    this.requestDraw();
  }

  handleDrop(event) {
    if (!this.handlers.onDrop) return;
    event.preventDefault();
    const quarter = this.dropQuarterAt(event);
    this.dropQuarter = null;
    // The preview stays where it was let go until the new state arrives
    if (quarter !== null) this.handlers.onDrop(quarter);
  }
}
