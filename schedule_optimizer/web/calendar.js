"use strict";

// The month calendar that opens from the date in the top bar, and the date
// helpers the page uses for "Today", the day on show and how far away it is.
//
// Dates are 'YYYY-MM-DD' strings, like the server's. They are turned into
// Date objects at UTC midnight, so counting days never trips over the
// clocks changing. Weeks start on Monday and have ISO week numbers, as in
// Sweden.
//
// The calendar shows one month. ‹ and › (or PageUp/PageDown) slide to the
// month before or after; the arrows stop at the first and last month with a
// forecast. Days with a forecast can be picked, the others are greyed out.
// Today has a ring, the day on show is filled, and days whose prices are
// made up are underlined with a dashed line (see the legend). Arrow keys
// move between days, Enter picks, Esc closes.

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const SHORT_DATE = new Intl.DateTimeFormat("en-GB",
  { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const LONG_DATE = new Intl.DateTimeFormat("en-GB",
  { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const MONTH_TITLE = new Intl.DateTimeFormat("en-GB",
  { month: "long", year: "numeric", timeZone: "UTC" });

/** 'YYYY-MM-DD' -> Date at UTC midnight. */
function parseDay(text) {
  const [year, month, day] = String(text).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

/** Date (UTC midnight) -> 'YYYY-MM-DD'. */
function dayText(date) {
  return date.toISOString().slice(0, 10);
}

/** Today on this computer's clock, as 'YYYY-MM-DD'. */
function localToday() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part, i) => String(part).padStart(i ? 2 : 4, "0")).join("-");
}

function addDays(text, days) {
  return dayText(new Date(parseDay(text).getTime() + days * DAY_MS));
}

/** The same day `months` months later, on the month's last day if it is shorter. */
function addMonths(text, months) {
  const date = parseDay(text);
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), last));
  return dayText(target);
}

function daysBetween(from, to) {
  return Math.round((parseDay(to) - parseDay(from)) / DAY_MS);
}

/** "Mon 21 Dec 2026" */
function shortDate(text) {
  return SHORT_DATE.format(parseDay(text)).replace(",", "");
}

/** "Monday 21 December 2026" */
function longDate(text) {
  return LONG_DATE.format(parseDay(text)).replace(",", "");
}

function count(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** How far the day is from today: "today", "tomorrow", "in 5 days",
 *  "in 2 weeks 3 days", "in 3 months 4 days", "2 weeks ago", ... */
function untilText(day, today) {
  const days = daysBetween(today, day);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  const n = Math.abs(days);
  let text;
  if (n < 7) {
    text = count(n, "day");
  } else if (n < 56) {
    text = count(Math.floor(n / 7), "week") + (n % 7 ? ` ${count(n % 7, "day")}` : "");
  } else {
    // Whole calendar months from the earlier day, then the days left over
    const [from, to] = days > 0 ? [today, day] : [day, today];
    let months = 0;
    while (addMonths(from, months + 1) <= to) months++;
    const rest = daysBetween(addMonths(from, months), to);
    text = count(months, "month") + (rest ? ` ${count(rest, "day")}` : "");
  }
  return days > 0 ? `in ${text}` : `${text} ago`;
}

/** The Thursday of the (Monday-first) week a date is in. */
function thursdayOf(date) {
  return new Date(date.getTime() + (3 - (date.getUTCDay() + 6) % 7) * DAY_MS);
}

/** ISO 8601 week number: week 1 holds the year's first Thursday. */
function isoWeek(date) {
  const thursday = thursdayOf(date);
  const firstThursday = thursdayOf(new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4)));
  return 1 + Math.round((thursday - firstThursday) / (7 * DAY_MS));
}

/** 'YYYY-MM' of a day. */
function monthOf(text) {
  return text.slice(0, 7);
}

class MonthCalendar {
  /** root: the (hidden) element the calendar is drawn in.
   *  handlers: onPick(day) when a day is picked, onClose() when it closes. */
  constructor(root, handlers) {
    this.root = root;
    this.handlers = handlers;
    this.dates = new Set();
    this.first = null;          // first and last day with a forecast
    this.last = null;
    this.selected = null;
    this.today = localToday();
    this.priceRanges = [];      // [{from, to, source, madeUp}]
    this.month = null;          // 'YYYY-MM' on show
    this.focusDay = null;       // the day keyboard focus is on
    this.anchor = null;
    root.addEventListener("keydown", event => this.onKey(event));
  }

  get isOpen() {
    return !this.root.hidden;
  }

  /** dates: sorted days with a forecast; selected: the day on show. */
  setData({ dates, selected, today, priceRanges }) {
    // Redrawing an open calendar moves the focus, so only when needed
    const key = JSON.stringify([dates, selected, today, priceRanges]);
    if (key === this.dataKey) return;
    this.dataKey = key;
    this.dates = new Set(dates);
    this.first = dates.length ? dates[0] : null;
    this.last = dates.length ? dates[dates.length - 1] : null;
    this.selected = selected;
    this.today = today;
    this.priceRanges = priceRanges || [];
    if (this.isOpen) this.render(0, false);
  }

  priceRange(day) {
    return this.priceRanges.find(r => r.from <= day && day <= r.to) || null;
  }

  open(anchor) {
    this.anchor = anchor;
    const start = this.selected || this.today;
    this.month = monthOf(start);
    this.focusDay = start;
    this.root.hidden = false;
    this.render(0, "day");
    this.place();
  }

  close(returnFocus = false) {
    if (!this.isOpen) return;
    this.root.hidden = true;
    if (returnFocus && this.anchor) this.anchor.focus();
    if (this.handlers.onClose) this.handlers.onClose();
  }

  toggle(anchor) {
    if (this.isOpen) this.close();
    else this.open(anchor);
  }

  /** Under the anchor, its right edge in line with it, inside the window. */
  place() {
    if (!this.anchor) return;
    const rect = this.anchor.getBoundingClientRect();
    const width = this.root.offsetWidth;
    const x = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    this.root.style.left = `${x}px`;
    this.root.style.top = `${rect.bottom + 8}px`;
  }

  canGo(step) {
    if (!this.first) return false;
    const target = monthOf(addMonths(`${this.month}-01`, step));
    return target >= monthOf(this.first) && target <= monthOf(this.last);
  }

  /** step: -1 or +1 month. focusDay: the day keyboard focus moves to,
   *  null when an arrow was pressed (focus stays on the arrow). */
  go(step, focusDay = null) {
    if (!this.canGo(step)) return;
    this.month = monthOf(addMonths(`${this.month}-01`, step));
    this.focusDay = focusDay || this.defaultFocus();
    this.render(step, focusDay !== null ? "day" : step < 0 ? "previous" : "next");
  }

  /** The day to focus in the month on show: the day on show, today or the 1st. */
  defaultFocus() {
    for (const day of [this.selected, this.today]) {
      if (day && monthOf(day) === this.month) return day;
    }
    return `${this.month}-01`;
  }

  pick(day) {
    if (!this.dates.has(day)) return;
    this.close();
    if (this.handlers.onPick) this.handlers.onPick(day);
  }

  // ------------------------------ Drawing ----------------------------- //

  /** direction: -1/+1 slides the new month in from the left/right, 0 does
   *  not. focus: "day", "previous", "next" or null (where focus goes). */
  render(direction, focus = null) {
    const previous = this.root.querySelector(".cal-grid");
    const head = el("div", { class: "cal-head" },
      el("button", { type: "button", class: "cal-arrow", text: "‹", "data-go": "previous",
                     "aria-label": "Previous month", disabled: !this.canGo(-1),
                     onclick: () => this.go(-1) }),
      el("div", { class: "cal-title", "aria-live": "polite",
                  text: MONTH_TITLE.format(parseDay(`${this.month}-01`)) }),
      el("button", { type: "button", class: "cal-arrow", text: "›", "data-go": "next",
                     "aria-label": "Next month", disabled: !this.canGo(1),
                     onclick: () => this.go(1) }));
    const grid = this.grid();
    const viewport = el("div", { class: "cal-viewport" }, grid);
    const legend = el("div", { class: "cal-legend" },
      el("span", { class: "key today" }, el("span", { class: "swatch" }), "Today"),
      el("span", { class: "key selected" }, el("span", { class: "swatch" }), "On show"),
      el("span", { class: "key made-up" }, el("span", { class: "swatch" }), "Made-up prices"));
    const foot = el("div", { class: "cal-foot" },
      el("button", { type: "button", class: "small", text: "Today",
                     disabled: !this.dates.has(this.today),
                     title: this.dates.has(this.today) ? `Show ${shortDate(this.today)}`
                                                        : "No forecast for today",
                     onclick: () => this.pick(this.today) }));

    const animate = direction !== 0 && previous &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (animate) {
      // The old month slides out while the new one slides in
      const old = previous.cloneNode(true);
      old.classList.add("cal-leaving");
      viewport.append(old);
      const options = { duration: 220, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)" };
      old.animate([{ transform: "translateX(0)" },
                   { transform: `translateX(${-direction * 100}%)` }], options)
        .finished.then(() => old.remove(), () => old.remove());
      grid.animate([{ transform: `translateX(${direction * 100}%)` },
                    { transform: "translateX(0)" }], options);
    }
    this.root.replaceChildren(head, viewport, legend, foot);
    const arrow = focus && this.root.querySelector(`[data-go="${focus}"]`);
    if (arrow && !arrow.disabled) arrow.focus();
    else if (focus) this.focus();
  }

  grid() {
    const first = parseDay(`${this.month}-01`);
    // Back to the Monday of the first week, then 6 weeks so the height stays put
    const start = new Date(first.getTime() - ((first.getUTCDay() + 6) % 7) * DAY_MS);
    const cells = [el("span", { class: "cal-wk", text: "Wk", title: "Week number" }),
                   ...WEEKDAYS.map(name => el("span", { class: "cal-wd", text: name }))];
    for (let week = 0; week < 6; week++) {
      const monday = new Date(start.getTime() + week * 7 * DAY_MS);
      cells.push(el("span", { class: "cal-wk", text: String(isoWeek(monday)) }));
      for (let d = 0; d < 7; d++) {
        const day = dayText(new Date(monday.getTime() + d * DAY_MS));
        cells.push(this.dayCell(day));
      }
    }
    return el("div", { class: "cal-grid", role: "grid",
                       "aria-label": MONTH_TITLE.format(first) }, ...cells);
  }

  dayCell(day) {
    const date = parseDay(day);
    if (monthOf(day) !== this.month) {
      return el("span", { class: "cal-day outside", text: String(date.getUTCDate()),
                          "aria-hidden": "true" });
    }
    const available = this.dates.has(day);
    const range = this.priceRange(day);
    const classes = ["cal-day"];
    if (!available) classes.push("off");
    if (day === this.today) classes.push("today");
    if (day === this.selected) classes.push("selected");
    if (range && range.madeUp) classes.push("made-up");
    const notes = [];
    if (day === this.today) notes.push("today");
    if (!available) notes.push("no forecast");
    else if (!range) notes.push("no prices");
    else if (range.madeUp) notes.push("made-up prices");
    return el("button", {
      type: "button", class: classes.join(" "), "data-day": day,
      text: String(date.getUTCDate()),
      tabindex: day === this.focusDay ? 0 : -1,
      "aria-disabled": available ? null : "true",
      "aria-current": day === this.selected ? "date" : null,
      "aria-label": longDate(day) + (notes.length ? `, ${notes.join(", ")}` : ""),
      title: shortDate(day) + (notes.length ? ` · ${notes.join(", ")}` : ""),
      onclick: () => this.pick(day),
    });
  }

  focus() {
    const button = this.root.querySelector(`.cal-grid:not(.cal-leaving) [data-day="${this.focusDay}"]`);
    if (button) button.focus();
  }

  // ----------------------------- Keyboard ---------------------------- //

  onKey(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.close(true);
      return;
    }
    const moves = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (!(event.key in moves) && event.key !== "PageUp" && event.key !== "PageDown") return;
    if (!event.target.closest(".cal-day")) return;
    event.preventDefault();
    const target = event.key in moves
      ? addDays(this.focusDay, moves[event.key])
      : addMonths(this.focusDay, event.key === "PageUp" ? -1 : 1);
    const step = monthOf(target) < this.month ? -1 : monthOf(target) > this.month ? 1 : 0;
    if (step === 0) {
      this.focusDay = target;
      for (const button of this.root.querySelectorAll(".cal-day[data-day]")) {
        button.tabIndex = button.dataset.day === target ? 0 : -1;
      }
      this.focus();
    } else if (this.canGo(step)) {
      this.go(step, target);
    }
  }
}
