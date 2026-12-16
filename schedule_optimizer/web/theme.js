"use strict";

// Colours and fonts of the web GUI: the same palettes as theme.py, so the
// browser and the Tkinter version look alike. app.js copies the palette
// into CSS variables (--bg, --card, ...) and the chart reads it directly.

const FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", ' +
                    'Arial, sans-serif';

// Machine colours, bright enough for both palettes
const PROCESS_COLORS = ["#6366f1", "#f59e0b", "#10b981", "#ec4899",
                        "#06b6d4", "#8b5cf6", "#84cc16", "#f97316"];

const LIGHT = {
  bg: "#f0f3f8",            // window
  card: "#ffffff",
  cardAlt: "#f6f8fb",       // table headings
  border: "#e1e6ee",
  text: "#172033",
  muted: "#66708a",
  input: "#f1f3f8",         // input fields, filled instead of outlined
  select: "#e4e2fd",        // selected table row
  control: "#e8ebf2",       // secondary buttons
  controlHover: "#dddff9",
  accent: "#5850ec",
  accentHover: "#4a42d6",
  accentSoft: "#ebeafd",
  onAccent: "#ffffff",
  header: "#3730a3",        // top bar
  headerText: "#ffffff",
  headerMuted: "#c7c9f5",
  headerButton: "#4840b8",
  headerButtonHover: "#5a52cc",
  success: "#16a34a",
  successHover: "#15803d",
  successSoft: "#e7f6ec",
  danger: "#e5484d",
  dangerSoft: "#fdecec",
  warning: "#f59e0b",
  warningSoft: "#fef3c7",   // made-up price badge
  warningText: "#92400e",
  // chart
  area: "#c9d3e3",
  closed: "#eef1f6",
  blocked: "#e6eaf1",
  grid: "#edf0f5",
  overCap: "#fde8e8",
  tooltipBg: "#172033",
  tooltipFg: "#ffffff",
  ghostBase: "#000000",     // ghost outlines are the machine colour blended towards this
  price: "#334155",         // price line and its axis
};

const DARK = {
  bg: "#0d1117",
  card: "#161b26",
  cardAlt: "#1b2130",
  border: "#273042",
  text: "#e6e9f2",
  muted: "#98a2b8",
  input: "#1f2636",
  select: "#2d2a5e",
  control: "#252d3e",
  controlHover: "#2f2d5c",
  accent: "#7c74ff",
  accentHover: "#8f88ff",
  accentSoft: "#24224a",
  onAccent: "#ffffff",
  header: "#1e1b4b",
  headerText: "#ffffff",
  headerMuted: "#a5a8e6",
  headerButton: "#2e2a6b",
  headerButtonHover: "#3b3684",
  success: "#34c46e",
  successHover: "#2aa85c",
  successSoft: "#132b1d",
  danger: "#ff5c62",
  dangerSoft: "#341719",
  warning: "#fbbf24",
  warningSoft: "#3a2a0a",
  warningText: "#fcd34d",
  area: "#3b475c",
  closed: "#0a0d14",
  blocked: "#192030",
  grid: "#222a3a",
  overCap: "#3a1c22",
  tooltipBg: "#e6e9f2",
  tooltipFg: "#0d1117",
  ghostBase: "#ffffff",
  price: "#cbd5e1",
};

const APPEARANCES = [["light", "Light"], ["dark", "Dark"], ["system", "Match system"]];
