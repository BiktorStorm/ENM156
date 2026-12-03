"use strict";

// Power chart drawn on an HTML canvas, the browser twin of powerChart.py. #
//
// One rectangle per quarter: the area forecast is the base and every
// process is stacked on top of it. Hovering shows a crosshair with time,
// power and the process under the mouse.
//
// Mouse:
//   click empty space   -> onClick(quarter)
//   click a process     -> onSelect(processId)
//   drag a process      -> onMove(processId, newStartIndex), snapped to quarters
//   right-click process -> onMenu(block, clientX, clientY), the app shows "Remove"
//
// A dragged process only snaps to valid starts (block.allowedStarts: inside
// the working hours, by the deadline, after its dependencies and while the
// machine is free); the time its dependencies rule out is shaded. The
// selected process gets arrows from the processes it waits for and a dashed
// "Due" line at its deadline.
//
// Optimisation proposal: ghosts are the processes the proposal would move,
// drawn as dashed outlines at their proposed position. Those processes are
// stacked last so the ghosts sit on the same base (area + processes that
// stay) and the top of a ghost is the proposed total load.

const QUARTERS_PER_DAY = 96;
const CHART_FONT = `12px ${FONT_FAMILY}`;
const CHART_FONT_BOLD = `600 12px ${FONT_FAMILY}`;
const TOOLTIP_LINE = 16;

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
    this.preview = null;
    this.colorFor = () => "#2f6fde";
    this.hours = null;
    this.ghosts = [];

    this.selectedId = null;
    this.hoverId = null;
    this.hoverQuarter = null;
    this.mouse = null;          // {x, y} while the mouse is over the chart
    this.drag = null;           // state while a process is dragged
    this.pendingMove = null;    // a dropped process, until the server answers

    // segments[quarter] = [[bottomKW, topKW, block], ...] for processes,
    // ghostSegments the same for the optimisation proposal
    this.segments = [];
    this.ghostSegments = [];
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
  }

  // ------------------------------ Data ------------------------------ //

  /** rows: combined profile, blocks: process blocks,
   *  preview: {name, kW, startIndex, endIndex} or null,
   *  hours: working hours from GUIinstance.getWorkingHours() or null,
   *  ghosts: blocks of the optimisation proposal (same ids as blocks). */
  setData({ rows, blocks, maxCap, preview, colorFor, hours, ghosts }) {
    Object.assign(this, { rows, blocks, maxCap, preview, colorFor, hours });
    this.ghosts = [...(ghosts || [])].sort((a, b) => a.startIndex - b.startIndex);
    this.drag = null;
    this.pendingMove = null;
    if (!blocks.some(b => b.id === this.selectedId)) this.selectedId = null;
    if (!blocks.some(b => b.id === this.hoverId)) this.hoverId = null;
    this.layout();
    this.requestDraw();
  }

  setTheme(colors) {
    this.c = { ...colors };
    this.requestDraw();
  }

  setSelected(processId) {
    if (processId !== this.selectedId) {
      this.selectedId = processId;
      this.requestDraw();
    }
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
    if (this.preview) {
      for (let q = this.preview.startIndex;
           q < Math.min(this.preview.endIndex, rows.length); q++) {
        previewTop[q] += this.preview.kW;
      }
    }
    this.stackTop = stackTop;
    if (!rows.length) return;
    const highest = Math.max(...previewTop, ...ghostTop, this.maxCap || 0);
    this.step = niceStep(highest * 1.1 || 1);
    this.yMax = Math.ceil(highest * 1.1 / this.step) * this.step || this.step;
  }

  // -------------------------- Coordinates --------------------------- //

  plotBox() {
    const m = PowerChart.MARGIN;
    return [m.left, m.top, this.width - m.right, this.height - m.bottom];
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
    this.drawClosedTime(top, bottom);
    this.drawBlockedTime(top, bottom);
    this.drawOverCapacity(top, bottom);
    this.drawGrid(left, right);
    this.drawBars();
    this.drawOutlines();
    this.drawGhosts();
    this.drawPreview();
    this.drawDeadline(top, bottom);
    this.drawDependencyArrows();
    this.drawCapacity(left, right);
    this.drawXAxis(bottom);
    this.drawLegend(left, top);
    this.drawCursor();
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
        this.bar(q, low, high, this.colorFor(block.machine));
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

  /** Processes that break a rule get a red outline, the hovered one a light
   *  one, the selected one and the processes it waits for a dark one. */
  drawOutlines() {
    const styles = new Map();
    for (const block of this.blocks) {
      if (PowerChart.breaksARule(block)) styles.set(block.id, [this.c.danger, 2]);
    }
    if (this.hoverId !== null) styles.set(this.hoverId, [this.c.muted, 1]);
    if (this.selectedId !== null) {
      const selected = this.blockById(this.selectedId);
      for (const depId of (selected && selected.dependsOn) || []) {
        styles.set(depId, [this.c.text, 1]);
      }
      styles.set(this.selectedId, [this.c.text, 2]);
    }
    const ctx = this.ctx;
    ctx.lineJoin = "round";
    for (const [blockId, [color, width]] of styles) {
      const spans = this.spans(this.segments, block => block.id === blockId);
      if (!spans.length) continue;
      this.stackPath(spans, width / 2);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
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

  drawPreview() {
    const p = this.preview;
    if (!p) return;
    const color = blend(this.colorFor(p.name), 0.6, this.c.card);
    for (let q = p.startIndex; q < Math.min(p.endIndex, this.rows.length); q++) {
      this.bar(q, this.stackTop[q], this.stackTop[q] + p.kW, color);
    }
  }

  /** Dashed line at the deadline of the selected (or dragged) process. */
  drawDeadline(top, bottom) {
    const blockId = this.drag ? this.drag.id : this.selectedId;
    const block = blockId !== null ? this.blockById(blockId) : null;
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

  /** Arrows from the end of each dependency to the selected process. */
  drawDependencyArrows() {
    const selected = this.selectedId !== null ? this.blockById(this.selectedId) : null;
    if (!selected) return;
    const [, top] = this.plotBox();
    const ctx = this.ctx;
    for (const depId of selected.dependsOn || []) {
      const dep = this.blockById(depId);
      if (!dep) continue;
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
    if (this.preview) items.push(["Preview", blend(this.colorFor(this.preview.name), 0.6, this.c.card)]);
    if (this.ghosts.length) items.push(["Proposed", null]);

    const ctx = this.ctx;
    let x = left;
    const y = top - 24;
    for (const [label, color] of items) {
      if (color === null) {   // ghost: dashed outline, no fill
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
    if (deps.length) lines.push("After " + deps.map(d => `#${d.id + 1} ${d.machine}`).join(", "));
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
    if (this.drag) {
      this.drawDragTooltip();
      return;
    }
    if (!this.mouse || this.hoverQuarter === null) return;
    const { x: ex, y: ey } = this.mouse;
    const quarter = this.hoverQuarter;
    const [left, top, right, bottom] = this.plotBox();
    const kW = this.kWAt(ey);
    const x = this.xOf(quarter + 0.5);
    this.line(x, top, x, bottom, this.c.text, 1, [2, 3]);
    this.line(left, ey, right, ey, this.c.text, 1, [2, 3]);

    const lines = [`${quarterToLabel(quarter)}–${quarterToLabel(quarter + 1)}   ${kW.toFixed(1)} kW`];
    if (!this.isWorking(quarter)) lines.push("Outside working hours");
    const hovered = this.blockAt(quarter, kW);
    const ghost = this.ghostAt(quarter, kW);
    if (hovered) {
      lines.push(`#${hovered.id + 1} ${hovered.machine}  ·  ${formatG(hovered.kW)} kW  ·  ` +
                 `${hovered.startTime}–${hovered.endTime}`);
      lines.push(...this.blockNotes(hovered));
      const proposed = this.ghosts.find(g => g.id === hovered.id);
      if (proposed && proposed !== ghost) {
        lines.push(`Proposed: move to ${proposed.startTime}–${proposed.endTime}`);
      }
    } else if (kW <= this.rows[quarter].areaKW) {
      lines.push(`Area forecast  ·  ${this.rows[quarter].areaKW.toFixed(1)} kW`);
    }
    if (ghost) {
      lines.push(`Proposed: #${ghost.id + 1} ${ghost.machine}  ` +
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
        this.setSelected(ghost.id);
        if (this.handlers.onSelect) this.handlers.onSelect(ghost.id);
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
    this.setSelected(block.id);
    this.setCursorShape("ew-resize");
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

  drawDragTooltip() {
    const drag = this.drag;
    if (!this.mouse) return;
    const end = drag.newStart + drag.duration;
    const lines = [`Move to ${quarterToLabel(drag.newStart)}–${quarterToLabel(end)}`];
    const lastStart = QUARTERS_PER_DAY - drag.duration;
    if (drag.newStart === drag.maxStart && drag.maxStart < lastStart &&
        drag.deadline !== null && end === drag.deadline) {
      lines.push(`Limited by the deadline ${quarterToLabel(drag.deadline)}`);
    } else if ((drag.newStart === drag.minStart && drag.minStart > 0) ||
               (drag.newStart === drag.maxStart && drag.maxStart < lastStart)) {
      lines.push("Limited by dependencies");
    }
    this.drawTooltip(this.mouse.x, this.mouse.y, lines);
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
      if (this.handlers.onSelect) this.handlers.onSelect(drag.id);
    }
  }

  handleRightClick(event) {
    event.preventDefault();
    const block = this.processAt(this.point(event));
    if (!block) return;
    this.setSelected(block.id);
    if (this.handlers.onSelect) this.handlers.onSelect(block.id);
    if (this.handlers.onMenu) this.handlers.onMenu(block, event.clientX, event.clientY);
  }
}
