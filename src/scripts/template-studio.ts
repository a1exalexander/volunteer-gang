// Client logic for the Instagram template studio (/templates).
// Ported from the Claude Design DCLogic prototype: one shared fundraiser
// state drives 25 fixed-size (1080px) export canvases; each can be downloaded
// as PNG or copied to the clipboard via src/lib/dom-to-png. State persists to
// localStorage and is seeded from the CMS "active fundraiser" on first visit.

import { fmtUAH, percentOf } from '../lib/format';
import { trackEvent } from '../lib/analytics';
import { nodeToBlob } from '../lib/dom-to-png';

const STORAGE_KEY = 'vg-tpl-state-v1';
const LAYOUT_STORAGE_KEY = 'vg-tpl-layout-v1';
const REMOVED_STORAGE_KEY = 'vg-tpl-removed-v1';
const FORMAT_STORAGE_KEY = 'vg-tpl-format-v1';
const LIKED_STORAGE_KEY = 'vg-tpl-liked-v1';
const CANVAS_IDS = ['announce', 'progress', 'urgent', 'push', 'report', 'thanks', 'closed', 'milestone', 'remaining', 'thermo', 'goalpost', 'photopost', 'photostory', 'halfway', 'deadline', 'share', 'weekly', 'quote', 'minimal', 'sos', 'closedstory', 'giftpost', 'giftstory', 'giftgrid', 'giftcountdown', 'reportbuy', 'reportthanks', 'reportsources', 'reportfull'];

/** How the shared photo sits in every slot: `cover` crops to fill the frame
 *  (no empty gaps), `contain` fits the whole photo inside it. */
type PhotoFit = 'cover' | 'contain';
const DEFAULT_PHOTO_FIT: PhotoFit = 'contain';

interface State {
  titleMain: string;
  titleAccent: string;
  desc: string;
  goal: number;
  raised: number;
  /** the single uploaded photo, shared by every template's photo slot */
  photo: string | null;
  /** cover ⇄ contain for that photo, applied to every slot at once */
  photoFit: PhotoFit;
  colors: Record<string, string>;
  /** editable status/kicker labels, keyed by the canvases' data-label roles */
  labels: Record<string, string>;
}

/** One element's edit: how far it was moved, and how it was resized. The two
 *  scales are independent, so an element can be stretched wider or narrower
 *  (taller or shorter) as well as resized proportionally. Layouts saved before
 *  stretching existed carry a single `scale`; readLayouts migrates that into
 *  an equal pair. */
interface LayoutValue {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  /** a text box's own layout width in canvas px — the copy re-wraps to it
   *  instead of being scaled. Absent = the template's width. */
  w?: number;
}

/** which way a resize handle pulls: both axes together, one on its own, or
 *  `box` — a text block's width, without scaling its copy */
type ResizeAxis = 'both' | 'x' | 'y' | 'box';

interface ActionIcons {
  download: string;
  copy: string;
  edit: string;
  done: string;
  reset: string;
  remove: string;
  success: string;
  error: string;
  like: string;
  eye: string;
  eyeOff: string;
}

type CardLayout = Record<string, LayoutValue>;
type LayoutStore = Record<string, CardLayout>;
/** cardId → list of node keys the user has removed from that card */
type RemovedStore = Record<string, string[]>;

/** Post/story toggle per card — only the resolution changes, not the design. */
type CardFormat = 'post' | 'story';
/** cardId → chosen format (absent = the card's native format) */
type FormatStore = Record<string, CardFormat>;
// Preview boxes are the 1080px canvas scaled by .tpl-scale (0.32963), so the
// preview height is the canvas height × that factor (1350→445, 1920→633).
const FORMAT_DIMS: Record<CardFormat, { canvas: number; preview: number }> = {
  post: { canvas: 1350, preview: 445 },
  story: { canvas: 1920, preview: 633 },
};
const FORMAT_META_FALLBACK: Record<CardFormat, { label: string; res: string }> = {
  post: { label: 'ПОСТ', res: '1080×1350' },
  story: { label: 'СТОРІЗ', res: '1080×1920' },
};

interface CardEditor {
  actions: HTMLElement;
  canvas: HTMLElement;
  button: HTMLButtonElement;
  resetButton: HTMLButtonElement;
  hint: HTMLElement;
  status: HTMLElement | null;
}

// Editing snaps to a virtual grid so a nudged element never ends up a stray
// pixel off. Offsets travel in GRID_STEP jumps (canvas pixels — i.e. of the
// 1080px export, not of the shrunken preview), and an element's edges and
// centre magnetise to the canvas frame, its padding box and its centre lines
// whenever they come within SNAP_TOLERANCE. Holding Alt drags freely.
const GRID_STEP = 16;
const SNAP_TOLERANCE = 10;
const SCALE_STEP = 0.05;
const SCALE_MIN = 0.35;
const SCALE_MAX = 3;
/** narrowest a text box can be pulled, in canvas px */
const BOX_MIN_WIDTH = 40;

/** the canvas box in its own pixels, plus the lines elements snap to */
interface CanvasFrame {
  borderLeft: number;
  borderTop: number;
  guidesX: number[];
  guidesY: number[];
}

interface DragState {
  mode: 'move' | 'scale' | 'box';
  /** the stores as they were before this drag — pushed to undo if it changed */
  before: HistorySnapshot;
  /** for a box resize: the measured width the drag started from, the stored
   *  width it started with (absent = the template's own), and what one canvas
   *  px of pointer travel adds to it (negative for a box pinned to the right) */
  originW: number;
  originBoxW: number | undefined;
  boxGain: number;
  /** for a resize: which axes the grabbed handle changes */
  axis: ResizeAxis;
  cardId: string;
  key: string;
  node: HTMLElement;
  canvas: HTMLElement;
  frame: CanvasFrame;
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
  originScaleX: number;
  originScaleY: number;
  /** how much the preview shrinks the 1080px canvas (not an element scale) */
  viewScale: number;
  /** the node's on-canvas box with its current offset taken out */
  baseX: number;
  baseY: number;
  /** its on-screen size in canvas px when the drag started — what a move snaps
   *  its edges by */
  width: number;
  height: number;
  /** distance from its transform origin out to the grabbed corner, which is
   *  what the pointer's travel is measured against while resizing */
  armX: number;
  armY: number;
}

// User-mixable template palette roles → the `--c-*` custom properties the
// canvases read. Defaults mirror the brand tokens baked into `.gallery`.
const DEFAULT_COLORS: Record<string, string> = {
  ink: '#0d0c0c',
  chalk: '#f5f1ec',
  pink: '#ff2e88',
  acid: '#c9e400',
  bubble: '#f4a6e3',
};
const COLOR_ROLES = Object.keys(DEFAULT_COLORS);

// Editable status/kicker labels baked into the canvases via `data-label`.
// The panel edits these; each value drives every canvas that shares the role
// (e.g. `closed` appears on three templates). Decorative glyphs (↓, ✕) live
// outside the bound span, so they are never part of the editable text.
const DEFAULT_LABELS_FALLBACK: Record<string, string> = {
  collect: 'ЗБІР НА',
  active: 'АКТИВНИЙ ЗБІР',
  urgent: 'ТЕРМІНОВО · ЗБІР',
  checks: 'ЧЕКИ ✓ ФОТО ✓',
  handover: 'ПЕРЕДАНО',
  closedKicker: 'ЗБІР ЗАКРИТО',
  closed: 'ЗАКРИТО',
  collected: 'ВЖЕ ЗІБРАНО',
  thermo: 'ТЕРМОМЕТР ЗБОРУ',
  equator: 'ЕКВАТОР ЗБОРУ',
  deadline: 'ЗАКРИВАЄМО СЬОГОДНІ',
  lastDay: 'останній день збору',
  checksWeekly: 'ЧЕКИ ✓',
  giftKicker: 'ПОДАРУНКИ ЗА ДОНАТИ',
  giftHeadline: 'Які подарунки',
  giftPreview: 'ПРЕВʼЮ ПОДАРУНКІВ',
  giftList: 'СПИСОК ПОДАРУНКІВ',
  giftItem1: 'ПОЗИЦІЯ 01',
  giftItem2: 'ПОЗИЦІЯ 02',
  giftItem3: 'ПОЗИЦІЯ 03',
  giftItem4: 'ПОЗИЦІЯ 04',
  giftFor: 'Подарунки за донат',
  giftBrigade: 'ПОДАРУНКИ ЗА ДОНАТ',
  reportKicker: 'ЗВІТ ПРО ЗБІР',
  reportRaisedTitle: 'ЗІБРАЛИ РАЗОМ',
  reportBoughtTitle: 'ЩО ПРИДБАЛИ',
  reportBought1: 'Позиція 01 · 1 шт',
  reportBought2: 'Позиція 02 · 1 шт',
  reportBought3: 'Позиція 03 · 1 шт',
  reportBought4: 'Позиція 04 · 1 шт',
  reportSourceTitle: 'ЗВІДКИ ЗІБРАЛИ',
  reportSource1: 'Банка monobank',
  reportSource2: 'Instagram · донати',
  reportSource3: 'Готівка · офлайн',
  reportDelivered: 'ПЕРЕДАНО БРИГАДІ',
  reportThanks: 'Дякуємо, банда',
  reportThanksBody: 'Кожен донат став справою: гроші закрили збір і поїхали на фронт.',
};
const LABEL_ROLES = Object.keys(DEFAULT_LABELS_FALLBACK);

interface StudioUiText {
  actions: {
    download: string;
    copy: string;
    edit: string;
    done: string;
    reset: string;
    resetAll: string;
    formatGroupAriaLabel: string;
    formatPostLabel: string;
    formatStoryLabel: string;
    saved: string;
    saveError: string;
    copied: string;
    copyError: string;
    resizeElementAriaLabel: string;
    stretchWidthAriaLabel: string;
    stretchHeightAriaLabel: string;
    removeElementAriaLabel: string;
    editHint: string;
    boxWidthAriaLabel: string;
    layersTitle: string;
    layerPhotoLabel: string;
    layerBlockLabel: string;
    hideLayerAriaLabel: string;
    showLayerAriaLabel: string;
    like: string;
    unlike: string;
  };
  labels: Record<string, string>;
}

const UI_TEXT_FALLBACK: StudioUiText = {
  actions: {
    download: 'PNG',
    copy: 'Копіювати',
    edit: 'Редагувати',
    done: 'Готово',
    reset: 'Скинути',
    resetAll: 'Скинути все',
    formatGroupAriaLabel: 'Формат',
    formatPostLabel: 'Пост',
    formatStoryLabel: 'Сторіз',
    saved: 'Збережено',
    saveError: 'Помилка збереження',
    copied: 'Скопійовано',
    copyError: 'Помилка копіювання',
    resizeElementAriaLabel: 'Змінити розмір елемента пропорційно',
    stretchWidthAriaLabel: 'Розтягнути елемент по ширині',
    stretchHeightAriaLabel: 'Розтягнути елемент по висоті',
    removeElementAriaLabel: 'Видалити елемент',
    editHint:
      'Елементи рухаються кроком 16 px і прилипають до країв, полів і центру. Alt — рухати вільно, стрілки — крок, Shift+стрілки — 4 кроки. Шар можна обрати кліком або в списку «Шари» зліва. Маркери: кутовий змінює розмір пропорційно, ↔ і ↕ розтягують ширину чи висоту, ⇥ змінює ширину текстового блоку без зміни шрифту; Ctrl+стрілки — розтягнути виділене. Cmd/Ctrl+Z — скасувати, Cmd/Ctrl+Shift+Z — повторити.',
    boxWidthAriaLabel: 'Змінити ширину текстового блоку',
    layersTitle: 'ШАРИ',
    layerPhotoLabel: 'Фото',
    layerBlockLabel: 'Блок',
    hideLayerAriaLabel: 'Сховати шар',
    showLayerAriaLabel: 'Показати шар',
    like: 'Вподобати',
    unlike: 'Вподобано',
  },
  labels: { ...DEFAULT_LABELS_FALLBACK },
};

const FALLBACK: State = {
  titleMain: '',
  titleAccent: '',
  desc: '',
  goal: 500000,
  raised: 341500,
  photo: null,
  photoFit: DEFAULT_PHOTO_FIT,
  colors: { ...DEFAULT_COLORS },
  labels: { ...DEFAULT_LABELS_FALLBACK },
};

// Only these keys survive merging — drops stale fields (e.g. the retired
// `no`/`jar`/`gift`) from old localStorage payloads and from the JSON seed.
const ALLOWED_KEYS: (keyof State)[] = ['titleMain', 'titleAccent', 'desc', 'goal', 'raised', 'photo', 'photoFit', 'colors', 'labels'];

function pick(obj: Record<string, unknown>): Partial<State> {
  const out: Partial<State> = {};
  for (const k of ALLOWED_KEYS) if (k in obj) (out as Record<string, unknown>)[k] = obj[k];
  return out;
}

// The pristine baseline: brand defaults plus the CMS "active fundraiser"
// seed, but *without* any localStorage overrides. It never changes after
// load, so it doubles as the target the header "Скинути все" button restores
// to and as the yardstick for detecting whether anything was edited.
function readSeed(): State {
  const base: State = {
    ...FALLBACK,
    colors: { ...DEFAULT_COLORS },
    // Keep CMS-configured default labels available during seed bootstrapping.
    labels: { ...DEFAULT_LABELS_FALLBACK, ...readStudioUi().labels },
  };
  const el = document.getElementById('vg-tpl-initial');
  try {
    if (el?.textContent) {
      const seeded = pick(JSON.parse(el.textContent));
      // The seed carries fundraiser fields + CMS-driven default labels.
      // Colours always fall back to the brand defaults.
      delete seeded.colors;
      return { ...base, ...seeded };
    }
  } catch {
    /* ignore malformed seed */
  }
  return base;
}

const SEED: State = readSeed();

function readInitial(): State {
  const base: State = { ...SEED, colors: { ...SEED.colors }, labels: { ...SEED.labels } };
  let saved: Record<string, unknown> = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
  } catch {
    /* ignore */
  }
  const merged = { ...base, ...pick(saved) };
  // Migration: the retired separate goods photo (`gift`) becomes the shared one.
  if (!merged.photo && typeof saved.gift === 'string') merged.photo = saved.gift;
  // A stale/hand-edited payload can't smuggle a bogus background-size in.
  if (merged.photoFit !== 'cover' && merged.photoFit !== 'contain') merged.photoFit = DEFAULT_PHOTO_FIT;
  // Deep-merge colours so a partial/stale saved object can't drop roles.
  const savedColors = merged.colors && typeof merged.colors === 'object' ? merged.colors : {};
  merged.colors = { ...DEFAULT_COLORS, ...savedColors };
  // Same for labels — a stale payload can't drop a role and blank a canvas.
  const savedLabels = merged.labels && typeof merged.labels === 'object' ? merged.labels : {};
  merged.labels = { ...DEFAULT_LABELS, ...savedLabels };
  return merged;
}

function readActionIcons(): ActionIcons {
  const fallback: ActionIcons = { download: '', copy: '', edit: '', done: '', reset: '', remove: '', success: '', error: '', like: '', eye: '', eyeOff: '' };
  const el = document.getElementById('vg-tpl-icons');
  if (!el?.textContent) return fallback;
  try {
    const parsed = JSON.parse(el.textContent) as Partial<ActionIcons>;
    return {
      download: typeof parsed.download === 'string' ? parsed.download : '',
      copy: typeof parsed.copy === 'string' ? parsed.copy : '',
      edit: typeof parsed.edit === 'string' ? parsed.edit : '',
      done: typeof parsed.done === 'string' ? parsed.done : '',
      reset: typeof parsed.reset === 'string' ? parsed.reset : '',
      remove: typeof parsed.remove === 'string' ? parsed.remove : '',
      success: typeof parsed.success === 'string' ? parsed.success : '',
      error: typeof parsed.error === 'string' ? parsed.error : '',
      like: typeof parsed.like === 'string' ? parsed.like : '',
      eye: typeof parsed.eye === 'string' ? parsed.eye : '',
      eyeOff: typeof parsed.eyeOff === 'string' ? parsed.eyeOff : '',
    };
  } catch {
    return fallback;
  }
}

function readStudioUi(): StudioUiText {
  const el = document.getElementById('vg-tpl-ui');
  if (!el?.textContent) return UI_TEXT_FALLBACK;
  try {
    const parsed = JSON.parse(el.textContent) as Partial<StudioUiText>;
    return {
      actions: {
        ...UI_TEXT_FALLBACK.actions,
        ...(parsed.actions && typeof parsed.actions === 'object' ? parsed.actions : {}),
      },
      labels: {
        ...DEFAULT_LABELS_FALLBACK,
        ...(parsed.labels && typeof parsed.labels === 'object' ? parsed.labels : {}),
      },
    };
  } catch {
    return UI_TEXT_FALLBACK;
  }
}

const studioUi = readStudioUi();
const DEFAULT_LABELS = { ...DEFAULT_LABELS_FALLBACK, ...studioUi.labels };
const FORMAT_META: Record<CardFormat, { label: string; res: string }> = {
  post: { label: studioUi.actions.formatPostLabel, res: FORMAT_META_FALLBACK.post.res },
  story: { label: studioUi.actions.formatStoryLabel, res: FORMAT_META_FALLBACK.story.res },
};

// The uploaded photo's own proportions, measured once the browser has decoded
// it. Everything that keeps a picture from being squashed — and that fits a
// slot to it — needs this, and it only arrives asynchronously.
let photoRatio: number | null = null;
let photoRatioSrc: string | null = null;
/** an upload asks for its slots to be re-fitted as soon as the ratio lands */
let fitSlotsWhenMeasured = false;

let state = readInitial();
const actionIcons = readActionIcons();
let editLayouts = readLayouts();
let removedNodes = readRemoved();
let cardFormats = readFormats();
let likedIds = readLiked();
/** each card's fixed original slot in the gallery flow, marked once at
 *  bind time so an unliked card can be dropped back exactly where it was */
const likeAnchors = new Map<string, Comment>();
const likeButtons = new Map<string, HTMLButtonElement>();
const cardEditors = new Map<string, CardEditor>();
/** the reverse of cardEditors' canvas, for lookups that start at an element */
const canvasCards = new WeakMap<HTMLElement, string>();
let activeCardId: string | null = null;
let dragState: DragState | null = null;
let drawerOpen = false;
// Per-card callbacks that restore the native post/story format, and the
// header's global reset button — both driven by resetAll().
const formatResetters: Array<() => void> = [];
let globalResetBtn: HTMLButtonElement | null = null;

// ---------- undo / redo (Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z, Ctrl+Y) ----------
// Covers the canvas edits: moves, resizes, text-box widths and removals. The
// two stores are only ever replaced, never mutated in place (setLayoutValue,
// removeNode…), so a snapshot is just a pair of references.
interface HistorySnapshot {
  layouts: LayoutStore;
  removed: RemovedStore;
}
const HISTORY_LIMIT = 100;
const undoStack: HistorySnapshot[] = [];
const redoStack: HistorySnapshot[] = [];

function snapshot(): HistorySnapshot {
  return { layouts: editLayouts, removed: removedNodes };
}

/** call right before a canvas edit lands (or with the state a drag began in) */
function recordHistory(before: HistorySnapshot = snapshot()): void {
  undoStack.push(before);
  if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
  redoStack.length = 0;
}

function clearHistory(): void {
  undoStack.length = 0;
  redoStack.length = 0;
}

function applySnapshot(target: HistorySnapshot): void {
  editLayouts = target.layouts;
  removedNodes = target.removed;
  persistLayouts();
  persistRemoved();
  cardEditors.forEach((_editor, cardId) => {
    applyCardLayout(cardId);
    applyRemovedState(cardId);
    updateCardControls(cardId);
  });
}

function stepHistory(redo: boolean): void {
  if (dragState) return;
  const from = redo ? redoStack : undoStack;
  const to = redo ? undoStack : redoStack;
  const target = from.pop();
  if (!target) return;
  to.push(snapshot());
  applySnapshot(target);
  trackTemplateEvent('card_history', { action: redo ? 'redo' : 'undo' });
}

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
  );
}

function trackTemplateEvent(action: string, params: Record<string, unknown> = {}): void {
  trackEvent('template_interaction', {
    section: 'templates',
    action,
    ...params,
  });
}

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* storage may be unavailable (private mode) — degrade silently */
  }
  updateGlobalReset();
}

/** a stored layout point, before migration — `scale` is the pre-stretch shape */
type StoredLayoutValue = Partial<LayoutValue> & { scale?: number };

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isLayoutValue(value: unknown): value is StoredLayoutValue {
  if (!value || typeof value !== 'object') return false;
  const point = value as StoredLayoutValue;
  return (
    isFiniteNumber(point.x) &&
    isFiniteNumber(point.y) &&
    (point.scale == null || isFiniteNumber(point.scale)) &&
    (point.scaleX == null || isFiniteNumber(point.scaleX)) &&
    (point.scaleY == null || isFiniteNumber(point.scaleY)) &&
    (point.w == null || isFiniteNumber(point.w))
  );
}

// Payloads written before elements could be stretched hold one `scale`; it
// becomes an equal scaleX/scaleY pair, so old edits reload unchanged.
function toLayoutValue(point: StoredLayoutValue): LayoutValue {
  const uniform = point.scale ?? 1;
  return {
    x: point.x ?? 0,
    y: point.y ?? 0,
    scaleX: point.scaleX ?? uniform,
    scaleY: point.scaleY ?? uniform,
    ...(point.w != null ? { w: point.w } : {}),
  };
}

function readLayouts(): LayoutStore {
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};

    const layouts: LayoutStore = {};
    for (const [cardId, cardLayout] of Object.entries(parsed as Record<string, unknown>)) {
      if (!cardLayout || typeof cardLayout !== 'object') continue;

      const nodes: CardLayout = {};
      for (const [nodeKey, point] of Object.entries(cardLayout as Record<string, unknown>)) {
        if (isLayoutValue(point)) {
          nodes[nodeKey] = toLayoutValue(point);
        }
      }

      if (Object.keys(nodes).length > 0) layouts[cardId] = nodes;
    }

    return layouts;
  } catch (error) {
    console.error('Could not read template layout edits.', error);
    return {};
  }
}

function persistLayouts(): void {
  try {
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(editLayouts));
  } catch (error) {
    console.error('Could not persist template layout edits.', error);
  }
}

function readRemoved(): RemovedStore {
  try {
    const raw = localStorage.getItem(REMOVED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};

    const removed: RemovedStore = {};
    for (const [cardId, keys] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(keys)) continue;
      const nodeKeys = keys.filter((k): k is string => typeof k === 'string');
      if (nodeKeys.length > 0) removed[cardId] = nodeKeys;
    }

    return removed;
  } catch (error) {
    console.error('Could not read removed template elements.', error);
    return {};
  }
}

function persistRemoved(): void {
  try {
    localStorage.setItem(REMOVED_STORAGE_KEY, JSON.stringify(removedNodes));
  } catch (error) {
    console.error('Could not persist removed template elements.', error);
  }
}

function readFormats(): FormatStore {
  try {
    const raw = localStorage.getItem(FORMAT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};

    const formats: FormatStore = {};
    for (const [cardId, fmt] of Object.entries(parsed as Record<string, unknown>)) {
      if (fmt === 'post' || fmt === 'story') formats[cardId] = fmt;
    }
    return formats;
  } catch (error) {
    console.error('Could not read template formats.', error);
    return {};
  }
}

function persistFormats(): void {
  try {
    localStorage.setItem(FORMAT_STORAGE_KEY, JSON.stringify(cardFormats));
  } catch (error) {
    console.error('Could not persist template formats.', error);
  }
  updateGlobalReset();
}

/** liked card ids, most-recently-liked first — that order is also the order
 *  they stack in #tpl-liked-section, so persisting it keeps a reload's
 *  layout identical to what the visitor left behind. */
function readLiked(): string[] {
  try {
    const raw = localStorage.getItem(LIKED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string' && CANVAS_IDS.includes(id));
  } catch (error) {
    console.error('Could not read liked templates.', error);
    return [];
  }
}

function persistLiked(): void {
  try {
    localStorage.setItem(LIKED_STORAGE_KEY, JSON.stringify(likedIds));
  } catch (error) {
    console.error('Could not persist liked templates.', error);
  }
}

function isDefaultLayoutValue(value: LayoutValue): boolean {
  return value.x === 0 && value.y === 0 && value.scaleX === 1 && value.scaleY === 1 && value.w == null;
}

function hasCardLayoutChanges(cardId: string): boolean {
  return Object.keys(editLayouts[cardId] ?? {}).length > 0;
}

function hasCardRemovals(cardId: string): boolean {
  return (removedNodes[cardId]?.length ?? 0) > 0;
}

function isNodeRemoved(cardId: string, key: string): boolean {
  return !!removedNodes[cardId]?.includes(key);
}

function hasCardEdits(cardId: string): boolean {
  return hasCardLayoutChanges(cardId) || hasCardRemovals(cardId);
}

function derived(): Record<string, string> {
  const goal = Math.max(1, Number(state.goal) || 0);
  const raised = Math.max(0, Number(state.raised) || 0);
  const pct = percentOf(raised, goal);
  return {
    titleMain: state.titleMain,
    titleAccent: state.titleAccent,
    desc: state.desc,
    percent: String(pct),
    percentCss: pct + '%',
    raisedFmt: fmtUAH(raised),
    goalFmt: fmtUAH(goal),
    remainingFmt: fmtUAH(Math.max(0, goal - raised)),
  };
}

function measurePhoto(src: string | null): void {
  if (src === photoRatioSrc) return;
  photoRatioSrc = src;
  photoRatio = null;
  if (!src) {
    fitSlotsWhenMeasured = false;
    return;
  }

  const img = new Image();
  img.onload = () => {
    // A newer photo may have been picked while this one was decoding.
    if (photoRatioSrc !== src || !img.naturalWidth || !img.naturalHeight) return;
    photoRatio = img.naturalWidth / img.naturalHeight;
    if (fitSlotsWhenMeasured) {
      fitSlotsWhenMeasured = false;
      fitPhotoSlots('upload');
    }
    applyPhotoSizing();
  };
  img.src = src;
}

/** every scale the element inherits, its own included — a slot nested in a
 *  stretched box is stretched by both */
function inheritedScale(el: HTMLElement): [number, number] {
  const canvas = el.closest<HTMLElement>('.canvas');
  const cardId = canvas ? canvasCards.get(canvas) : undefined;
  if (!canvas || !cardId) return [1, 1];

  let sx = 1;
  let sy = 1;
  let node: HTMLElement | null = el;
  while (node && node !== canvas) {
    const key = node.dataset.tplEditNode;
    if (key) {
      const value = getLayoutValue(cardId, key);
      sx *= value.scaleX;
      sy *= value.scaleY;
    }
    node = node.parentElement;
  }
  return [sx, sy];
}

// Stretching a container must not stretch the picture in it. The container is
// resized by a transform, and a transform stretches the background it paints
// as well — so the background is sized here in the box *before* that transform,
// small enough on the pulled axis that the stretch lands it back at its true
// proportions. What the user gets is a frame they can pull to any shape with
// the photo sitting in it — whole (contain) or filling it (cover) — never
// squashed. Without a measured photo, or an unstretched box, the plain keyword
// already does exactly this.
function photoBackgroundSize(el: HTMLElement): string {
  const ratio = photoRatio;
  if (!ratio) return state.photoFit;

  const [sx, sy] = inheritedScale(el);
  if (sx === 1 && sy === 1) return state.photoFit;

  const boxWidth = el.offsetWidth * sx;
  const boxHeight = el.offsetHeight * sy;
  if (!boxWidth || !boxHeight) return state.photoFit;

  // `contain` is led by whichever side runs out first, `cover` by the other.
  const widthLed = (state.photoFit === 'contain') === (ratio > boxWidth / boxHeight);
  const drawnWidth = widthLed ? boxWidth : boxHeight * ratio;
  const drawnHeight = widthLed ? boxWidth / ratio : boxHeight;

  return `${(drawnWidth / sx).toFixed(2)}px ${(drawnHeight / sy).toFixed(2)}px`;
}

function applyPhotoSizing(scope: ParentNode = document): void {
  scope.querySelectorAll<HTMLElement>('[data-photo]').forEach((el) => {
    el.style.backgroundSize = photoBackgroundSize(el);
  });
}

function render(): void {
  const v = derived();

  document.querySelectorAll<HTMLElement>('[data-bind]').forEach((el) => {
    const key = el.dataset.bind;
    if (key && key in v) el.textContent = v[key];
  });

  document.querySelectorAll<HTMLElement>('[data-label]').forEach((el) => {
    const role = el.dataset.label;
    if (role && role in state.labels) el.textContent = state.labels[role];
  });

  document.querySelectorAll<HTMLElement>('[data-bar]').forEach((el) => {
    el.style.width = v.percentCss;
  });

  document.querySelectorAll<HTMLElement>('[data-bar-v]').forEach((el) => {
    el.style.height = v.percentCss;
  });

  measurePhoto(state.photo);

  const hasPhoto = !!state.photo;
  document.querySelectorAll<HTMLElement>('[data-photo]').forEach((el) => {
    el.style.backgroundImage = hasPhoto ? `url("${state.photo}")` : 'none';
    el.style.display = hasPhoto ? 'block' : 'none';
    el.style.backgroundSize = photoBackgroundSize(el);
  });
  document.querySelectorAll<HTMLElement>('[data-nophoto]').forEach((el) => {
    el.style.display = hasPhoto ? 'none' : 'flex';
  });

  updatePhotoControls();
}

function updatePhotoControls(): void {
  const clearBtn = document.getElementById('tpl-photo-clear');
  if (clearBtn) clearBtn.style.display = state.photo ? 'inline-block' : 'none';

  const fitBtn = document.getElementById('tpl-photo-fit-slots');
  if (fitBtn) fitBtn.style.display = state.photo ? 'inline-block' : 'none';

  const dropzone = document.getElementById('tpl-photo-drop');
  if (dropzone) dropzone.classList.toggle('has-photo', !!state.photo);

  const thumb = document.getElementById('tpl-photo-thumb');
  if (thumb) thumb.style.backgroundImage = state.photo ? `url("${state.photo}")` : 'none';

  updatePhotoFitControls();
}

// ---------- cover ⇄ contain switch for the shared photo ----------
function updatePhotoFitControls(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-photo-fit]').forEach((btn) => {
    const active = btn.dataset.photoFit === state.photoFit;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function bindPhotoFit(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-photo-fit]').forEach((btn) => {
    const fit = btn.dataset.photoFit;
    if (fit !== 'cover' && fit !== 'contain') return;
    btn.addEventListener('click', () => {
      if (state.photoFit === fit) return;
      state.photoFit = fit;
      persist();
      render();
      trackTemplateEvent('photo_fit_changed', { fit });
    });
  });
  updatePhotoFitControls();
}

type FieldEl = HTMLInputElement | HTMLTextAreaElement;

function bindField(id: string, key: keyof State, numeric = false): void {
  const el = document.getElementById(id) as FieldEl | null;
  if (!el) return;
  const current = state[key];
  el.value = current == null ? '' : String(current);
  el.addEventListener('input', () => {
    if (numeric) {
      (state[key] as unknown as number) = el.value === '' ? 0 : Number(el.value);
    } else {
      (state[key] as unknown as string) = el.value;
    }
    persist();
    render();
  });
  el.addEventListener('change', () => {
    trackTemplateEvent('field_updated', {
      field: key,
      kind: numeric ? 'number' : 'text',
      value_length: numeric ? undefined : el.value.trim().length,
      is_empty: el.value.trim().length === 0,
    });
  });
}

// ---------- template colour mixer ----------
function applyColors(): void {
  const gallery = document.querySelector<HTMLElement>('.gallery');
  if (!gallery) return;
  for (const role of COLOR_ROLES) {
    gallery.style.setProperty('--c-' + role, state.colors[role] ?? DEFAULT_COLORS[role]);
  }
}

function bindColors(): void {
  document.querySelectorAll<HTMLInputElement>('[data-color]').forEach((inp) => {
    const role = inp.dataset.color;
    if (!role) return;
    if (state.colors[role]) inp.value = state.colors[role];
    inp.addEventListener('input', () => {
      state.colors = { ...state.colors, [role]: inp.value };
      persist();
      applyColors();
    });
    inp.addEventListener('change', () => {
      trackTemplateEvent('color_updated', { role });
    });
  });

  document.getElementById('tpl-colors-reset')?.addEventListener('click', () => {
    state.colors = { ...DEFAULT_COLORS };
    document.querySelectorAll<HTMLInputElement>('[data-color]').forEach((inp) => {
      const role = inp.dataset.color;
      if (role && DEFAULT_COLORS[role]) inp.value = DEFAULT_COLORS[role];
    });
    persist();
    applyColors();
    trackTemplateEvent('colors_reset');
  });
}

// ---------- editable template labels (status / kicker badges) ----------
function bindLabels(): void {
  document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-label-input]').forEach((inp) => {
    const role = inp.dataset.labelInput;
    if (!role || !LABEL_ROLES.includes(role)) return;
    inp.value = state.labels[role] ?? DEFAULT_LABELS[role] ?? '';
    inp.addEventListener('input', () => {
      state.labels = { ...state.labels, [role]: inp.value };
      persist();
      render();
    });
    inp.addEventListener('change', () => {
      trackTemplateEvent('label_updated', {
        role,
        value_length: inp.value.trim().length,
        is_empty: inp.value.trim().length === 0,
      });
    });
  });

  document.getElementById('tpl-labels-reset')?.addEventListener('click', () => {
    state.labels = { ...DEFAULT_LABELS };
    document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-label-input]').forEach((inp) => {
      const role = inp.dataset.labelInput;
      if (role && DEFAULT_LABELS[role] != null) inp.value = DEFAULT_LABELS[role];
    });
    persist();
    render();
    trackTemplateEvent('labels_reset');
  });
}

function bindImage(inputId: string, clearId: string): void {
  const fileInput = document.getElementById(inputId) as HTMLInputElement | null;
  const dropzone = document.getElementById('tpl-photo-drop');

  // Re-fits the slots by hand — after the frames were dragged about, or a
  // format switch left them a different shape.
  document.getElementById('tpl-photo-fit-slots')?.addEventListener('click', () => {
    if (state.photo) fitPhotoSlots('button');
  });

  const loadFile = (file: File | null | undefined, source: 'picker' | 'drop'): void => {
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => {
      state.photo = String(reader.result);
      persist();
      // A fresh photo brings its own proportions: the slots take them on as
      // soon as render() has had the picture measured.
      fitSlotsWhenMeasured = true;
      render();
      trackTemplateEvent('photo_uploaded', {
        source,
        mime: file.type,
        size_kb: Math.round(file.size / 1024),
      });
    };
    reader.readAsDataURL(file);
  };

  fileInput?.addEventListener('change', () => {
    loadFile(fileInput.files && fileInput.files[0], 'picker');
    fileInput.value = '';
  });

  if (dropzone) {
    const stop = (e: Event): void => {
      e.preventDefault();
      e.stopPropagation();
    };
    ['dragenter', 'dragover'].forEach((evt) =>
      dropzone.addEventListener(evt, (e) => {
        stop(e);
        dropzone.classList.add('is-dragover');
      })
    );
    ['dragleave', 'dragend'].forEach((evt) =>
      dropzone.addEventListener(evt, (e) => {
        stop(e);
        dropzone.classList.remove('is-dragover');
      })
    );
    dropzone.addEventListener('drop', (e) => {
      stop(e);
      dropzone.classList.remove('is-dragover');
      loadFile((e as DragEvent).dataTransfer?.files?.[0], 'drop');
    });
  }

  document.getElementById(clearId)?.addEventListener('click', () => {
    state.photo = null;
    persist();
    render();
    trackTemplateEvent('photo_cleared');
  });
}

function hasOwnText(el: HTMLElement): boolean {
  return Array.from(el.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
}

function hasVisualStyle(style: CSSStyleDeclaration): boolean {
  return (
    style.backgroundColor !== 'rgba(0, 0, 0, 0)' ||
    style.backgroundImage !== 'none' ||
    style.borderTopWidth !== '0px' ||
    style.borderRightWidth !== '0px' ||
    style.borderBottomWidth !== '0px' ||
    style.borderLeftWidth !== '0px' ||
    style.clipPath !== 'none'
  );
}

function hasInlineChildrenOnly(el: HTMLElement): boolean {
  return Array.from(el.children).every((child) => child.tagName === 'BR' || child.tagName === 'SPAN');
}

function hasCompositeChildren(el: HTMLElement): boolean {
  const children = Array.from(el.children);
  return children.length > 1 || children.some((child) => child.tagName !== 'BR' && child.tagName !== 'SPAN');
}

function isEditableCandidate(el: HTMLElement, canvas: HTMLElement): boolean {
  if (el === canvas) return false;

  const style = getComputedStyle(el);
  const directChild = el.parentElement === canvas;
  const bound = !!(el.dataset.bind || el.dataset.bar || el.dataset.barV || el.dataset.photo || el.dataset.nophoto || el.dataset.exportOptional);
  const hasText = hasOwnText(el) || (el.children.length === 0 && !!el.textContent?.trim());
  const leafTextBlock = hasText && hasInlineChildrenOnly(el);
  const positioned = style.position === 'absolute';
  const visual = hasVisualStyle(style);
  const compositeChildren = hasCompositeChildren(el);
  // A block wrapping an editable label span reads as a text block even when
  // the span is its only child (so plain-colour kickers stay drag/removable).
  const hasLabelChild = !!el.querySelector(':scope > [data-label]');

  if (bound && style.display !== 'inline') return true;
  if (directChild) return true;
  if (positioned) return true;
  if (compositeChildren) return true;
  if (hasLabelChild && style.display !== 'inline') return true;
  if (leafTextBlock && style.display !== 'inline') return true;
  if (visual && (hasText || compositeChildren || el.children.length <= 1)) return true;
  return false;
}

function shouldSkipNestedEditable(el: HTMLElement): boolean {
  const parentEditable = el.parentElement?.closest('[data-tpl-edit-node]');
  if (!parentEditable) return false;

  const style = getComputedStyle(el);
  const hasText = hasOwnText(el) || (el.children.length === 0 && !!el.textContent?.trim());
  const leafTextBlock = hasText && hasInlineChildrenOnly(el);
  const visual = hasVisualStyle(style);
  const positioned = style.position === 'absolute';
  const compositeChildren = hasCompositeChildren(el);

  return !positioned && !visual && !compositeChildren && (style.display === 'inline' || leafTextBlock);
}

function nodePath(canvas: HTMLElement, el: HTMLElement): string {
  const segments: number[] = [];
  let current: HTMLElement | null = el;

  while (current && current !== canvas) {
    const parentNode = current.parentNode;
    if (!(parentNode instanceof HTMLElement)) break;
    const parentEl: HTMLElement = parentNode;
    segments.unshift(Array.prototype.indexOf.call(parentEl.children, current));
    current = parentEl;
  }

  return segments.join('-');
}

function getLayoutValue(cardId: string, key: string): LayoutValue {
  return editLayouts[cardId]?.[key] ?? { x: 0, y: 0, scaleX: 1, scaleY: 1 };
}

function setLayoutValue(cardId: string, key: string, value: LayoutValue): void {
  const nextCardLayout = { ...(editLayouts[cardId] ?? {}) };

  if (isDefaultLayoutValue(value)) {
    delete nextCardLayout[key];
  } else {
    nextCardLayout[key] = value;
  }

  if (Object.keys(nextCardLayout).length === 0) {
    const nextLayouts = { ...editLayouts };
    delete nextLayouts[cardId];
    editLayouts = nextLayouts;
    return;
  }

  editLayouts = {
    ...editLayouts,
    [cardId]: nextCardLayout,
  };
}

// ---------- grid + guide snapping ----------
interface AxisSnap {
  offset: number;
  /** the canvas line the element locked onto, if any (drives the guide line) */
  guide: number | null;
}

// Prefers a magnetised guide when one of the element's three anchors (start,
// centre, end) is close enough; otherwise falls back to the plain grid, which
// also keeps the untouched position (offset 0) reachable and sticky.
function snapOffset(raw: number, base: number, size: number, guides: number[]): AxisSnap {
  const start = base + raw;
  const anchors = [start, start + size / 2, start + size];

  let best: AxisSnap | null = null;
  let bestDelta = Infinity;
  for (const guide of guides) {
    for (const anchor of anchors) {
      const delta = guide - anchor;
      if (Math.abs(delta) <= SNAP_TOLERANCE && Math.abs(delta) < Math.abs(bestDelta)) {
        bestDelta = delta;
        // Rounded to the rendered precision so measurement noise can't leave
        // an untouched element with a 0.0001px "edit".
        best = { offset: Math.round((raw + delta) * 10) / 10, guide };
      }
    }
  }

  return best ?? { offset: Math.round(raw / GRID_STEP) * GRID_STEP, guide: null };
}

function clampScale(value: number): number {
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, value));
}

function snapScale(value: number): number {
  return Math.round((Math.round(value / SCALE_STEP) * SCALE_STEP) * 100) / 100;
}

/** clamp a dragged scale, and land it on a SCALE_STEP unless Alt frees it */
function fitScale(value: number, free: boolean): number {
  const clamped = clampScale(value);
  return free ? clamped : snapScale(clamped);
}

function readCanvasFrame(canvas: HTMLElement): CanvasFrame {
  const style = getComputedStyle(canvas);
  const num = (value: string): number => parseFloat(value) || 0;
  const borderLeft = num(style.borderLeftWidth);
  const borderTop = num(style.borderTopWidth);
  const width = canvas.offsetWidth;
  const height = canvas.offsetHeight;
  const contentLeft = borderLeft + num(style.paddingLeft);
  const contentRight = width - num(style.borderRightWidth) - num(style.paddingRight);
  const contentTop = borderTop + num(style.paddingTop);
  const contentBottom = height - num(style.borderBottomWidth) - num(style.paddingBottom);

  return {
    borderLeft,
    borderTop,
    guidesX: [0, contentLeft, width / 2, contentRight, width],
    guidesY: [0, contentTop, height / 2, contentBottom, height],
  };
}

// One pair of guide lines per canvas, created on first drag and kept out of
// the export (data-export-ignore) — they only exist to show what snapped.
const canvasGuides = new WeakMap<HTMLElement, { v: HTMLElement; h: HTMLElement }>();

function guideLines(canvas: HTMLElement): { v: HTMLElement; h: HTMLElement } {
  const existing = canvasGuides.get(canvas);
  if (existing) return existing;

  const make = (modifier: string): HTMLElement => {
    const line = document.createElement('div');
    line.className = `tpl-guide tpl-guide--${modifier}`;
    line.dataset.exportIgnore = 'true';
    line.setAttribute('aria-hidden', 'true');
    line.hidden = true;
    canvas.append(line);
    return line;
  };

  const lines = { v: make('v'), h: make('h') };
  canvasGuides.set(canvas, lines);
  return lines;
}

function showGuides(canvas: HTMLElement, frame: CanvasFrame, x: number | null, y: number | null): void {
  const lines = guideLines(canvas);
  // Absolutely positioned children start at the padding box, so shift the
  // border-box coordinates the guides are measured in.
  lines.v.hidden = x == null;
  if (x != null) lines.v.style.left = `${x - frame.borderLeft}px`;
  lines.h.hidden = y == null;
  if (y != null) lines.h.style.top = `${y - frame.borderTop}px`;
}

function hideGuides(canvas: HTMLElement): void {
  const lines = canvasGuides.get(canvas);
  if (!lines) return;
  lines.v.hidden = true;
  lines.h.hidden = true;
}

function formatTransform(base: string, value: LayoutValue, unsquash: [number, number] = [1, 1]): string {
  const [fx, fy] = unsquash;
  // Applied outermost, so it lands in the parent's space and cancels exactly
  // the part of the parent's stretch that would have squashed this element.
  const fix = fx === 1 && fy === 1 ? '' : `scale(${fx.toFixed(3)}, ${fy.toFixed(3)})`;
  const move = value.x === 0 && value.y === 0 ? '' : `translate(${value.x.toFixed(1)}px, ${value.y.toFixed(1)}px)`;
  // Two factors rather than one: an element that was stretched has a different
  // scale on each axis, and an untouched pair still prints as scale(1, 1).
  const scale =
    value.scaleX === 1 && value.scaleY === 1
      ? ''
      : `scale(${value.scaleX.toFixed(3)}, ${value.scaleY.toFixed(3)})`;
  return [fix, move, scale, base].filter(Boolean).join(' ').trim();
}

// A photo container gets pulled to the shape of the picture — by hand or by
// «Підлаштувати рамки» — and everything else riding in it (a «ЗБІР НА» badge
// in the corner, a caption) would be pulled out of shape with it. Scaling such
// a child back by this factor leaves the two stretches multiplying out to one
// even number, their geometric mean: the child keeps its own proportions and
// still grows and shrinks with the box the way it always did.
function unsquashFactor(cardId: string, node: HTMLElement): [number, number] {
  const canvas = node.closest<HTMLElement>('.canvas');
  if (!canvas) return [1, 1];

  let sx = 1;
  let sy = 1;
  let parent = node.parentElement;
  while (parent && parent !== canvas) {
    const key = parent.dataset.tplEditNode;
    if (key && isPhotoContainer(parent)) {
      const value = getLayoutValue(cardId, key);
      sx *= value.scaleX;
      sy *= value.scaleY;
    }
    parent = parent.parentElement;
  }

  if (sx === sy || !sx || !sy) return [1, 1];
  const mean = Math.sqrt(sx * sy);
  return [mean / sx, mean / sy];
}

/** the corner a template pinned an element to, so an un-squashed child stays
 *  pinned there instead of drifting off it */
function pinnedOrigin(node: HTMLElement): string {
  const x = node.style.left !== '' ? 'left' : node.style.right !== '' ? 'right' : 'center';
  const y = node.style.top !== '' ? 'top' : node.style.bottom !== '' ? 'bottom' : 'center';
  return `${x} ${y}`;
}

// Three ways to resize, one grip each: the corner one scales both axes at once
// (what the studio has always done), while ↔ and ↕ pull a single axis, so an
// element — a photo above all — can be stretched wider or narrower without
// changing its other side. The drag maths lives in the pointermove handler.
function resizeHandleLabels(): Array<[ResizeAxis, string]> {
  return [
    ['x', studioUi.actions.stretchWidthAriaLabel],
    ['y', studioUi.actions.stretchHeightAriaLabel],
    ['both', studioUi.actions.resizeElementAriaLabel],
    ['box', studioUi.actions.boxWidthAriaLabel],
  ];
}

// One toolbar per canvas — remove plus the three resize grips — parked over
// whichever element is selected. It hangs off the canvas rather than off the
// element for two reasons: photos sit on their own layer *below* the copy (see
// the layering rules in vg.css), so a toolbar nested inside one would be
// buried under the text and unclickable; and out here it can't be clipped by
// an element's own overflow or shrunk by its scale. Kept out of the export by
// data-export-ignore, like the snap guides.
const canvasChrome = new WeakMap<HTMLElement, HTMLElement>();

/** how close to the canvas edge a pushed-back toolbar may sit, in canvas px */
const CHROME_MARGIN = 10;

function chromeFor(cardId: string, canvas: HTMLElement): HTMLElement {
  const existing = canvasChrome.get(canvas);
  if (existing) return existing;

  const chrome = document.createElement('div');
  chrome.className = 'tpl-edit-chrome';
  chrome.dataset.exportIgnore = 'true';
  chrome.hidden = true;

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'tpl-remove-btn';
  remove.dataset.tplRemoveHandle = 'true';
  remove.setAttribute('aria-label', studioUi.actions.removeElementAriaLabel);
  if (actionIcons.remove) {
    remove.innerHTML = `<span class="tpl-btn-icon" aria-hidden="true">${actionIcons.remove}</span>`;
  } else {
    remove.textContent = '✕';
  }
  remove.addEventListener('click', (event) => {
    event.stopPropagation();
    const key = selectedNode(canvas)?.dataset.tplEditNode;
    if (key) removeNode(cardId, key, 'button');
  });
  chrome.append(remove);

  for (const [axis, label] of resizeHandleLabels()) {
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = `tpl-edit-handle tpl-edit-handle--${axis}`;
    handle.dataset.tplScaleHandle = axis;
    handle.setAttribute('aria-label', label);
    chrome.append(handle);
  }

  canvas.append(chrome);
  canvasChrome.set(canvas, chrome);
  return chrome;
}

function selectedNode(canvas: HTMLElement): HTMLElement | null {
  return canvas.querySelector<HTMLElement>('[data-tpl-edit-node].is-selected');
}

function hideChrome(canvas: HTMLElement): void {
  const chrome = canvasChrome.get(canvas);
  if (chrome) chrome.hidden = true;
}

// Parks the toolbar on the selected element's bottom-right corner, in the
// canvas's own pixels — and keeps it inside the canvas, since an element
// stretched past the edge would otherwise carry its toolbar out of reach and
// leave no way to pull it back.
function placeChrome(cardId: string): void {
  const editor = cardEditors.get(cardId);
  if (!editor) return;

  const canvas = editor.canvas;
  const node = selectedNode(canvas);
  if (!node) {
    hideChrome(canvas);
    return;
  }

  const chrome = chromeFor(cardId, canvas);
  chrome.hidden = false;
  const boxHandle = chrome.querySelector<HTMLElement>('[data-tpl-scale-handle="box"]');
  if (boxHandle) boxHandle.hidden = !isTextBox(node);

  // The gallery shows the 1080px canvas at about a third of its size, which
  // would leave the buttons a few pixels wide — too small to aim at, let alone
  // tap. Scaling the toolbar back up by the same factor renders it at the size
  // vg.css gives it, whatever the preview does; it then covers viewScale-times
  // more canvas, which the clamp below has to account for.
  const viewScale = getCanvasScale(canvas);
  chrome.style.transform = viewScale === 1 ? '' : `scale(${(1 / viewScale).toFixed(3)})`;

  const canvasRect = canvas.getBoundingClientRect();
  const nodeRect = node.getBoundingClientRect();
  const frame = readCanvasFrame(canvas);
  // Absolutely positioned children start at the padding box, so the border
  // comes off the border-box coordinates everything here is measured in.
  const right = (nodeRect.right - canvasRect.left) / viewScale - frame.borderLeft;
  const bottom = (nodeRect.bottom - canvasRect.top) / viewScale - frame.borderTop;
  const width = chrome.offsetWidth / viewScale;
  const height = chrome.offsetHeight / viewScale;
  const maxLeft = canvas.offsetWidth - frame.borderLeft - width - CHROME_MARGIN;
  const maxTop = canvas.offsetHeight - frame.borderTop - height - CHROME_MARGIN;

  const clamp = (value: number, max: number): number => Math.max(CHROME_MARGIN, Math.min(value, max));
  chrome.style.left = `${clamp(right - width - CHROME_MARGIN, maxLeft)}px`;
  chrome.style.top = `${clamp(bottom - height - CHROME_MARGIN, maxTop)}px`;
}

/** the boxes a photo is poured into: a slot's frame, the picture itself, or a
 *  plain box a template wraps around nothing but the picture and its
 *  placeholder — never a column that also carries copy */
function isPhotoContainer(node: HTMLElement): boolean {
  if (
    node.dataset.photoSlot !== undefined ||
    node.dataset.photo !== undefined ||
    node.dataset.nophoto !== undefined
  ) {
    return true;
  }

  const children = Array.from(node.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement && child.dataset.exportIgnore !== 'true'
  );
  return (
    children.length > 0 &&
    children.some((child) => child.dataset.photo !== undefined) &&
    children.every((child) => child.dataset.photo !== undefined || child.dataset.nophoto !== undefined)
  );
}

/** a block of copy, whose width can be changed so the text re-wraps */
function isTextBox(node: HTMLElement): boolean {
  return !!node.textContent?.trim() && !isPhotoContainer(node);
}

/** a photo laid over the whole canvas is the card's backdrop, not a slot */
function isBackdrop(node: HTMLElement, canvas: HTMLElement): boolean {
  return node.offsetWidth >= canvas.offsetWidth * 0.98 && node.offsetHeight >= canvas.offsetHeight * 0.98;
}

// Gives every photo slot the shape of the photo itself, so a portrait picture
// gets a portrait frame and a landscape one a landscape frame, with no empty
// margins left inside. The slot is fitted *within* the footprint the template
// gave it — one side keeps its length and the other shortens — so a fitted
// slot never spills over the canvas or over the copy beside it. Backdrops are
// left alone: a photo covering the whole card is meant to fill it, and the
// cover/contain switch is what decides how.
function fitPhotoSlots(source: 'upload' | 'button'): void {
  const ratio = photoRatio;
  if (!ratio) {
    fitSlotsWhenMeasured = true;
    return;
  }

  const before = snapshot();
  let fitted = 0;
  cardEditors.forEach((editor, cardId) => {
    const canvas = editor.canvas;
    const done = new Set<string>();
    const fittedBefore = fitted;

    canvas.querySelectorAll<HTMLElement>('[data-tpl-edit-node]').forEach((node) => {
      const key = node.dataset.tplEditNode;
      if (!key || done.has(key)) return;
      if (!isPhotoContainer(node) || isBackdrop(node, canvas)) return;

      const width = node.offsetWidth;
      const height = node.offsetHeight;
      if (!width || !height) return;
      done.add(key);

      const boxRatio = width / height;
      const round = (value: number): number => Math.round(clampScale(value) * 1000) / 1000;
      const current = getLayoutValue(cardId, key);
      const next: LayoutValue =
        ratio > boxRatio
          ? { ...current, scaleX: 1, scaleY: round(boxRatio / ratio) }
          : { ...current, scaleX: round(ratio / boxRatio), scaleY: 1 };

      if (next.scaleX === current.scaleX && next.scaleY === current.scaleY) return;
      setLayoutValue(cardId, key, next);
      fitted += 1;
    });

    if (fitted > fittedBefore) {
      applyCardLayout(cardId);
      updateCardControls(cardId);
    }
  });

  if (!fitted) return;
  recordHistory(before);
  persistLayouts();
  applyPhotoSizing();
  trackTemplateEvent('photo_slots_fitted', { source, slots: fitted });
}

function selectNode(cardId: string, node: HTMLElement): void {
  const editor = cardEditors.get(cardId);
  if (!editor) return;
  editor.canvas.querySelectorAll<HTMLElement>('[data-tpl-edit-node].is-selected').forEach((n) => {
    if (n !== node) n.classList.remove('is-selected');
  });
  node.classList.add('is-selected');
  placeChrome(cardId);
  syncLayers();
}

function clearSelection(cardId: string): void {
  const editor = cardEditors.get(cardId);
  if (!editor) return;
  editor.canvas.querySelectorAll<HTMLElement>('[data-tpl-edit-node].is-selected').forEach((n) => {
    n.classList.remove('is-selected');
  });
  hideChrome(editor.canvas);
  syncLayers();
}

function applyRemovedState(cardId: string): void {
  const editor = cardEditors.get(cardId);
  if (!editor) return;

  const removed = new Set(removedNodes[cardId] ?? []);
  editor.canvas.querySelectorAll<HTMLElement>('[data-tpl-edit-node]').forEach((node) => {
    const key = node.dataset.tplEditNode;
    const isRemoved = !!key && removed.has(key);
    node.classList.toggle('tpl-node-removed', isRemoved);
    if (isRemoved) node.classList.remove('is-selected');
  });

  if (!selectedNode(editor.canvas)) hideChrome(editor.canvas);
  if (cardId === activeCardId) syncLayers();
}

function removeNode(cardId: string, key: string, source: 'button' | 'keyboard' | 'layers'): void {
  if (!isNodeRemoved(cardId, key)) {
    recordHistory();
    removedNodes = {
      ...removedNodes,
      [cardId]: [...(removedNodes[cardId] ?? []), key],
    };
    trackTemplateEvent('card_element_removed', { card_id: cardId, source });
  }
  applyRemovedState(cardId);
  updateCardControls(cardId);
  persistRemoved();
}

// ---------- layers list (sidebar) ----------
// While a card is being edited the sidebar lists its editable elements, so a
// small badge or a photo buried under copy can be picked without hunting for
// it on the canvas. Picking one selects it exactly like a click would — drag,
// grips, arrows and Delete all act on it — and the eye hides / restores it.
const LAYER_HOVER_CLASS = 'tpl-layer-hover';

function layerLabel(node: HTMLElement): string {
  if (isPhotoContainer(node)) return studioUi.actions.layerPhotoLabel;
  const text = node.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  if (!text) return studioUi.actions.layerBlockLabel;
  return text.length > 32 ? `${text.slice(0, 31)}…` : text;
}

/** how many editable boxes this one sits inside — the row's indent */
function layerDepth(node: HTMLElement, canvas: HTMLElement): number {
  let depth = 0;
  for (let parent = node.parentElement; parent && parent !== canvas; parent = parent.parentElement) {
    if (parent.dataset.tplEditNode) depth += 1;
  }
  return depth;
}

/** the element a layer key stands for — the visible half when a photo and its
 *  placeholder share one key */
function layerNode(canvas: HTMLElement, key: string): HTMLElement | null {
  const nodes = Array.from(canvas.querySelectorAll<HTMLElement>(`[data-tpl-edit-node="${key}"]`));
  return nodes.find((node) => node.getClientRects().length > 0) ?? nodes[0] ?? null;
}

function syncLayers(): void {
  const section = document.getElementById('tpl-layers');
  const list = document.getElementById('tpl-layers-list');
  if (!section || !list) return;

  document.querySelectorAll(`.${LAYER_HOVER_CLASS}`).forEach((el) => el.classList.remove(LAYER_HOVER_CLASS));

  const cardId = activeCardId;
  const editor = cardId ? cardEditors.get(cardId) : undefined;
  section.hidden = !editor;
  if (!cardId || !editor) {
    list.replaceChildren();
    return;
  }

  // The list is rebuilt on every change; keep keyboard focus on the same row.
  const focused = document.activeElement;
  const focusRow = focused instanceof HTMLElement && list.contains(focused) ? focused.closest<HTMLElement>('li') : null;
  const focusKey = focusRow?.dataset.layerKey;
  const focusClass = focused instanceof HTMLElement ? focused.className : '';

  const canvas = editor.canvas;
  const selectedKey = selectedNode(canvas)?.dataset.tplEditNode;
  const seen = new Set<string>();
  const rows: HTMLElement[] = [];

  canvas.querySelectorAll<HTMLElement>('[data-tpl-edit-node]').forEach((el) => {
    const key = el.dataset.tplEditNode;
    if (!key || seen.has(key)) return;
    seen.add(key);

    const node = layerNode(canvas, key) ?? el;
    const removed = isNodeRemoved(cardId, key);

    const row = document.createElement('li');
    row.className = 'layer-row';
    row.dataset.layerKey = key;
    row.classList.toggle('is-selected', key === selectedKey);
    row.classList.toggle('is-removed', removed);
    row.style.setProperty('--depth', String(layerDepth(node, canvas)));

    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'layer-name';
    name.textContent = layerLabel(node);
    name.disabled = removed;
    name.addEventListener('click', () => {
      selectNode(cardId, node);
      node.closest('.tpl')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });

    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'layer-eye';
    eye.setAttribute('aria-label', removed ? studioUi.actions.showLayerAriaLabel : studioUi.actions.hideLayerAriaLabel);
    const eyeIcon = removed ? actionIcons.eyeOff : actionIcons.eye;
    if (eyeIcon) eye.innerHTML = eyeIcon;
    else eye.textContent = removed ? '○' : '●';
    eye.addEventListener('click', () => {
      if (removed) restoreNode(cardId, key);
      else removeNode(cardId, key, 'layers');
    });

    row.addEventListener('pointerenter', () => node.classList.add(LAYER_HOVER_CLASS));
    row.addEventListener('pointerleave', () => node.classList.remove(LAYER_HOVER_CLASS));
    row.append(name, eye);
    rows.push(row);
  });

  list.replaceChildren(...rows);

  if (focusKey && focusClass) {
    const row = rows.find((r) => r.dataset.layerKey === focusKey);
    const target = Array.from(row?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
      (btn) => btn.className === focusClass && !btn.disabled
    );
    (target ?? row?.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus();
  }
}

/** brings one removed element back (the eye toggle in the layers list) */
function restoreNode(cardId: string, key: string): void {
  if (!isNodeRemoved(cardId, key)) return;
  recordHistory();
  const keys = (removedNodes[cardId] ?? []).filter((k) => k !== key);
  const nextRemoved = { ...removedNodes };
  if (keys.length) nextRemoved[cardId] = keys;
  else delete nextRemoved[cardId];
  removedNodes = nextRemoved;
  applyRemovedState(cardId);
  updateCardControls(cardId);
  persistRemoved();
  trackTemplateEvent('card_element_restored', { card_id: cardId });
}

function restoreCardRemovals(cardId: string): void {
  if (!removedNodes[cardId]) return;

  const nextRemoved = { ...removedNodes };
  delete nextRemoved[cardId];
  removedNodes = nextRemoved;
  applyRemovedState(cardId);
  updateCardControls(cardId);
  persistRemoved();
  trackTemplateEvent('card_removed_elements_reset', { card_id: cardId });
}

function applyOffset(cardId: string, node: HTMLElement): void {
  const key = node.dataset.tplEditNode;
  if (!key) return;

  const base = node.dataset.tplEditBaseTransform ?? '';
  const unsquash = unsquashFactor(cardId, node);
  const value = getLayoutValue(cardId, key);
  node.style.transform = formatTransform(base, value, unsquash);
  node.style.transformOrigin = unsquash[0] === 1 && unsquash[1] === 1 ? '' : pinnedOrigin(node);
  applyBoxWidth(node, value.w);
}

// A text box's own width: the copy re-wraps to it at its own font size, unlike
// a scale. The template's inline sizing is kept in data-* at registration, so
// dropping the edit hands the element back exactly as it was. Only touched when
// a width is (or was) set — writing '' to every node would wipe inline flex.
const BOX_STYLE_PROPS = ['width', 'maxWidth', 'flexGrow', 'flexShrink'] as const;

function applyBoxWidth(node: HTMLElement, width: number | undefined): void {
  if (width != null) {
    if (node.dataset.tplEditBoxed !== 'true') {
      node.dataset.tplEditBoxed = 'true';
      node.dataset.tplEditBaseBox = JSON.stringify(BOX_STYLE_PROPS.map((prop) => node.style[prop]));
    }
    node.style.width = `${width.toFixed(1)}px`;
    node.style.maxWidth = 'none';
    node.style.flexGrow = '0';
    node.style.flexShrink = '0';
    return;
  }

  if (node.dataset.tplEditBoxed !== 'true') return;
  let saved: string[] = [];
  try {
    saved = JSON.parse(node.dataset.tplEditBaseBox ?? '[]');
  } catch {
    /* fall through to clearing */
  }
  BOX_STYLE_PROPS.forEach((prop, i) => {
    node.style[prop] = saved[i] ?? '';
  });
  delete node.dataset.tplEditBoxed;
  delete node.dataset.tplEditBaseBox;
}

// Repaints every node under one layout key — a photo and its placeholder
// share a key, so both halves of a slot follow the same drag.
function applyLayoutKey(cardId: string, key: string): void {
  const editor = cardEditors.get(cardId);
  if (!editor) return;

  editor.canvas.querySelectorAll<HTMLElement>(`[data-tpl-edit-node="${key}"]`).forEach((node) => {
    applyOffset(cardId, node);
    // Whatever rides inside it has to be un-squashed against its new shape.
    node.querySelectorAll<HTMLElement>('[data-tpl-edit-node]').forEach((child) => applyOffset(cardId, child));
  });

  // A resized container changes how the photo in it has to be drawn to keep
  // its proportions, and the toolbar rides on the element's corner.
  applyPhotoSizing(editor.canvas);
  if (selectedNode(editor.canvas)?.dataset.tplEditNode === key) placeChrome(cardId);
}

function applyCardLayout(cardId: string): void {
  const editor = cardEditors.get(cardId);
  if (!editor) return;

  editor.canvas.querySelectorAll<HTMLElement>('[data-tpl-edit-node]').forEach((node) => {
    applyOffset(cardId, node);
  });

  applyPhotoSizing(editor.canvas);
  // Every element just moved back under the toolbar parked on one of them.
  if (activeCardId === cardId) placeChrome(cardId);
}

function setButtonLabel(button: HTMLElement, iconMarkup: string, label: string): void {
  if (!iconMarkup) {
    button.textContent = label;
    return;
  }
  button.innerHTML = `<span class="tpl-btn-icon" aria-hidden="true">${iconMarkup}</span><span>${label}</span>`;
}

function updateCardResetButton(cardId: string): void {
  const editor = cardEditors.get(cardId);
  if (!editor) return;

  const shouldRender = activeCardId === cardId && hasCardEdits(cardId);
  const isRendered = editor.resetButton.parentElement === editor.actions;

  if (shouldRender && !isRendered) {
    if (editor.status) {
      editor.actions.insertBefore(editor.resetButton, editor.status);
    } else {
      editor.actions.append(editor.resetButton);
    }
    return;
  }

  if (!shouldRender && isRendered) editor.resetButton.remove();
}

function updateCardEditButton(cardId: string): void {
  const editor = cardEditors.get(cardId);
  if (!editor) return;

  const editing = activeCardId === cardId;
  editor.button.classList.toggle('is-active', editing);
  setButtonLabel(
    editor.button,
    editing ? actionIcons.done : actionIcons.edit,
    editing ? studioUi.actions.done : studioUi.actions.edit
  );
  editor.button.setAttribute('aria-pressed', String(editing));
}

function updateCardControls(cardId: string): void {
  updateCardEditButton(cardId);
  updateCardResetButton(cardId);
  updateGlobalReset();
}

function clearCardLayout(cardId: string): void {
  if (!editLayouts[cardId]) return;

  const nextLayouts = { ...editLayouts };
  delete nextLayouts[cardId];
  editLayouts = nextLayouts;
  applyCardLayout(cardId);
  updateCardControls(cardId);
  persistLayouts();
}

// A photo slot is one thing to the editor: the picture, the dashed
// placeholder standing in for it and the frame drawn around them must never
// come apart while being dragged or scaled.
function isPhotoLayer(el: HTMLElement): boolean {
  return el.dataset.photo !== undefined || el.dataset.nophoto !== undefined;
}

/** the picture itself, the placeholder's hint text — never a separate element */
function isInsidePhotoLayer(el: HTMLElement): boolean {
  return !!el.parentElement?.closest('[data-photo],[data-nophoto]');
}

function isInsideEditableBox(el: HTMLElement, canvas: HTMLElement, editable: Set<HTMLElement>): boolean {
  let parent = el.parentElement;
  while (parent && parent !== canvas) {
    if (editable.has(parent)) return true;
    parent = parent.parentElement;
  }
  return false;
}

// A full-bleed slot has no box of its own — the picture and its placeholder
// are plain siblings. Giving them one layout key keeps whichever half is
// visible under the same transform (and removes them together).
function pairedPhotoKey(el: HTMLElement): string | null {
  if (el.dataset.nophoto === undefined) return null;
  const photo = Array.from(el.parentElement?.children ?? []).find(
    (sibling): sibling is HTMLElement =>
      sibling instanceof HTMLElement && sibling.dataset.photo !== undefined && !!sibling.dataset.tplEditNode
  );
  return photo?.dataset.tplEditNode ?? null;
}

function registerEditableNodes(cardId: string, canvas: HTMLElement): void {
  const walker = document.createTreeWalker(canvas, NodeFilter.SHOW_ELEMENT);
  const candidates: HTMLElement[] = [];

  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!(node instanceof HTMLElement)) continue;
    if (!isEditableCandidate(node, canvas)) continue;
    if (shouldSkipNestedEditable(node)) continue;

    candidates.push(node);
  }

  // Photo layers sitting inside an editable box belong to that box, so only
  // the box itself stays draggable — and nothing inside a layer ever is.
  const candidateSet = new Set(candidates);
  const editableNodes = candidates.filter((node) => {
    if (isInsidePhotoLayer(node)) return false;
    return !(isPhotoLayer(node) && isInsideEditableBox(node, canvas, candidateSet));
  });

  for (const node of editableNodes) {
    // Document order guarantees the picture is keyed before its placeholder.
    node.dataset.tplEditNode = pairedPhotoKey(node) ?? nodePath(canvas, node);
    node.dataset.tplEditBaseTransform = node.style.transform;
    applyOffset(cardId, node);
  }
}

/** where the element grows out of, as a fraction of its box (0.5 = centred) */
function originFraction(node: HTMLElement): [number, number] {
  const [x, y] = getComputedStyle(node).transformOrigin.split(' ');
  const fraction = (value: string, size: number): number => {
    const parsed = parseFloat(value);
    return size && Number.isFinite(parsed) ? parsed / size : 0.5;
  };
  return [fraction(x, node.offsetWidth), fraction(y ?? x, node.offsetHeight)];
}

function getCanvasScale(canvas: HTMLElement): number {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !canvas.offsetWidth) return 1;
  return rect.width / canvas.offsetWidth;
}

function setCardEditing(cardId: string, editing: boolean): void {
  const editor = cardEditors.get(cardId);
  if (!editor) return;

  if (editing && activeCardId && activeCardId !== cardId) setCardEditing(activeCardId, false);
  if (!editing && dragState?.cardId === cardId) finishDragging();
  if (!editing) clearSelection(cardId);

  editor.canvas.classList.toggle('canvas--editing', editing);
  editor.hint.hidden = !editing;
  if (!editing) hideGuides(editor.canvas);
  activeCardId = editing ? cardId : activeCardId === cardId ? null : activeCardId;
  updateCardControls(cardId);
  syncLayers();
  if (editing) document.getElementById('studio-panel')?.scrollTo({ top: 0, behavior: 'smooth' });
  trackTemplateEvent('card_edit_mode_changed', { card_id: cardId, enabled: editing });
}

function finishDragging(): void {
  if (!dragState) return;
  const stateAtDrag = dragState;
  const finalValue = getLayoutValue(stateAtDrag.cardId, stateAtDrag.key);
  const changed =
    finalValue.x !== stateAtDrag.originX ||
    finalValue.y !== stateAtDrag.originY ||
    finalValue.scaleX !== stateAtDrag.originScaleX ||
    finalValue.scaleY !== stateAtDrag.originScaleY ||
    finalValue.w !== stateAtDrag.originBoxW;
  if (changed) recordHistory(stateAtDrag.before);
  dragState.node.classList.remove('is-dragging', 'is-scaling', 'is-scaling-x', 'is-scaling-y', 'is-scaling-box');
  if (dragState.node.hasPointerCapture(dragState.pointerId)) {
    dragState.node.releasePointerCapture(dragState.pointerId);
  }
  hideGuides(dragState.canvas);
  persistLayouts();
  dragState = null;
  if (changed) {
    trackTemplateEvent('card_element_transformed', {
      card_id: stateAtDrag.cardId,
      mode: stateAtDrag.mode,
      ...(stateAtDrag.mode !== 'move' ? { axis: stateAtDrag.axis } : {}),
    });
  }
}

/** the axis a grabbed handle resizes along ('both' when nothing was grabbed) */
function readResizeAxis(handle: HTMLElement | null): ResizeAxis {
  const axis = handle?.dataset.tplScaleHandle;
  return axis === 'x' || axis === 'y' || axis === 'box' ? axis : 'both';
}

/** the cursor-matching class worn while a resize is in flight */
function scalingClass(axis: ResizeAxis): string {
  return axis === 'both' ? 'is-scaling' : `is-scaling-${axis}`;
}

/** arrow key → [x, y] direction of a one-step nudge */
const ARROW_NUDGE: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

function updateLikedSectionVisibility(): void {
  const section = document.getElementById('tpl-liked-section');
  if (section) section.hidden = likedIds.length === 0;
}

function updateLikeButton(cardId: string): void {
  const button = likeButtons.get(cardId);
  if (!button) return;
  const liked = likedIds.includes(cardId);
  button.classList.toggle('is-liked', liked);
  button.setAttribute('aria-pressed', String(liked));
  setButtonLabel(button, actionIcons.like, liked ? studioUi.actions.unlike : studioUi.actions.like);
}

/** Moves `card` to where its liked state says it belongs: right after the
 *  liked-section header (newest like closest to it) when liked, or back onto
 *  its own anchor — its fixed original slot in the gallery flow — otherwise. */
function placeCardForLikeState(cardId: string, card: HTMLElement): void {
  const likedSection = document.getElementById('tpl-liked-section');
  if (likedIds.includes(cardId)) {
    likedSection?.after(card);
  } else {
    likeAnchors.get(cardId)?.after(card);
  }
}

function setCardLiked(cardId: string, liked: boolean, card: HTMLElement): void {
  const wasLiked = likedIds.includes(cardId);
  if (liked === wasLiked) return;

  likedIds = liked ? [cardId, ...likedIds.filter((id) => id !== cardId)] : likedIds.filter((id) => id !== cardId);
  persistLiked();
  updateLikeButton(cardId);
  updateLikedSectionVisibility();
  placeCardForLikeState(cardId, card);
  trackTemplateEvent('card_liked', { card_id: cardId, liked });
}

function bindCardLikes(): void {
  const likedSection = document.getElementById('tpl-liked-section');
  if (!likedSection) return;

  document.querySelectorAll<HTMLElement>('.tpl').forEach((card) => {
    const actions = card.querySelector<HTMLElement>('.tpl-actions');
    const exportBtn = actions?.querySelector<HTMLElement>('[data-dl]');
    const cardId = exportBtn?.dataset.dl;
    if (!actions || !cardId || !CANVAS_IDS.includes(cardId)) return;

    // Mark this card's pristine slot in the gallery flow before anything can
    // move it, so unliking it later has somewhere exact to put it back.
    const anchor = document.createComment(`tpl-anchor-${cardId}`);
    card.before(anchor);
    likeAnchors.set(cardId, anchor);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cp-btn tpl-like-btn';
    button.dataset.likeCard = cardId;
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => setCardLiked(cardId, !likedIds.includes(cardId), card));
    likeButtons.set(cardId, button);
    updateLikeButton(cardId);

    const status = actions.querySelector<HTMLElement>('.tpl-status');
    if (status) {
      actions.insertBefore(button, status);
    } else {
      actions.append(button);
    }
  });

  // Bring already-liked cards (from a previous visit) into the liked section,
  // oldest like first so the most recent one ends up nearest the header.
  [...likedIds].reverse().forEach((cardId) => {
    const card = likeButtons.get(cardId)?.closest<HTMLElement>('.tpl');
    if (card) likedSection.after(card);
  });
  updateLikedSectionVisibility();
}

function bindCardEditors(): void {
  document.querySelectorAll<HTMLElement>('.tpl').forEach((card) => {
    const actions = card.querySelector<HTMLElement>('.tpl-actions');
    const canvas = card.querySelector<HTMLElement>('.canvas');
    const exportBtn = actions?.querySelector<HTMLElement>('[data-dl]');
    const cardId = exportBtn?.dataset.dl;
    if (!actions || !canvas || !cardId || !CANVAS_IDS.includes(cardId)) return;

    registerEditableNodes(cardId, canvas);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cp-btn tpl-edit-btn';
    button.dataset.editCard = cardId;
    button.setAttribute('aria-pressed', 'false');
    setButtonLabel(button, actionIcons.edit, studioUi.actions.edit);
    button.addEventListener('click', () => setCardEditing(cardId, activeCardId !== cardId));

    const resetButton = document.createElement('button');
    resetButton.type = 'button';
    resetButton.className = 'ghost-btn tpl-reset-btn';
    setButtonLabel(resetButton, actionIcons.reset, studioUi.actions.reset);
    resetButton.addEventListener('click', () => {
      const hadEdits = hasCardEdits(cardId);
      if (hadEdits) recordHistory();
      clearCardLayout(cardId);
      restoreCardRemovals(cardId);
      if (hadEdits) trackTemplateEvent('card_edits_reset', { card_id: cardId });
    });

    const status = actions.querySelector<HTMLElement>('.tpl-status');
    if (status) {
      actions.insertBefore(button, status);
    } else {
      actions.append(button);
    }

    // Spelling out the grid step / free-drag keys only while the card is
    // actually in edit mode, so the gallery stays uncluttered otherwise.
    const hint = document.createElement('p');
    hint.className = 'tpl-edit-hint';
    hint.textContent = studioUi.actions.editHint;
    hint.hidden = true;
    card.append(hint);

    canvas.addEventListener('pointerdown', (event) => {
      if (activeCardId !== cardId) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;

      // The remove button handles its own click; don't start a drag under it,
      // and a click that lands between the toolbar's buttons is not a click on
      // the canvas behind it — it must not drop the selection.
      if (target.closest<HTMLElement>('[data-tpl-remove-handle]')) return;
      if (target.classList.contains('tpl-edit-chrome')) return;

      // A grip belongs to the element the toolbar is parked on, which is the
      // selected one — the toolbar itself hangs off the canvas, not off it.
      const handle = target.closest<HTMLElement>('[data-tpl-scale-handle]');
      const axis = readResizeAxis(handle);
      const selected = selectedNode(canvas);
      let node = handle ? selected : target.closest<HTMLElement>('[data-tpl-edit-node]');
      // A layer picked in the sidebar stays the one that is dragged wherever
      // it shows, even under copy sitting on top of it — unless the press lands
      // on something inside it, which drills down into that child.
      if (!handle && selected && node !== selected && !(node && selected.contains(node))) {
        const box = selected.getBoundingClientRect();
        if (event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom) {
          node = selected;
        }
      }
      if (!node || !canvas.contains(node)) {
        clearSelection(cardId);
        return;
      }

      const key = node.dataset.tplEditNode;
      if (!key) return;

      // Clicking an element selects it, bringing up its toolbar.
      selectNode(cardId, node);

      const layoutValue = getLayoutValue(cardId, key);
      const rect = node.getBoundingClientRect();
      const canvasRect = canvas.getBoundingClientRect();
      const viewScale = getCanvasScale(canvas);
      const width = Math.max(1, rect.width / viewScale);
      const height = Math.max(1, rect.height / viewScale);
      const [originX, originY] = originFraction(node);
      // A box resize measures the pointer's travel in the element's own pixels,
      // so it has to undo every scale the element sits under, its own included;
      // a box pinned to the right grows leftwards, so the travel flips.
      const pinnedRight = node.style.right !== '' && node.style.left === '';
      const boxGain = (pinnedRight ? -1 : 1) / (inheritedScale(node)[0] || 1);

      dragState = {
        mode: handle ? (axis === 'box' ? 'box' : 'scale') : 'move',
        before: snapshot(),
        originW: layoutValue.w ?? node.offsetWidth,
        originBoxW: layoutValue.w,
        boxGain,
        axis,
        cardId,
        key,
        node,
        canvas,
        frame: readCanvasFrame(canvas),
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: layoutValue.x,
        originY: layoutValue.y,
        originScaleX: layoutValue.scaleX,
        originScaleY: layoutValue.scaleY,
        viewScale,
        baseX: (rect.left - canvasRect.left) / viewScale - layoutValue.x,
        baseY: (rect.top - canvasRect.top) / viewScale - layoutValue.y,
        width,
        height,
        // How far the grabbed corner sits from the point the element grows
        // out of: half the box for the usual centred origin, all of it for one
        // pinned to a corner.
        armX: Math.max(1, width * (1 - originX)),
        armY: Math.max(1, height * (1 - originY)),
      };

      node.classList.add(handle ? scalingClass(axis) : 'is-dragging');
      node.setPointerCapture(event.pointerId);
      event.preventDefault();
    });

    cardEditors.set(cardId, { actions, canvas, button, resetButton, hint, status });
    canvasCards.set(canvas, cardId);
    applyRemovedState(cardId);
    updateCardControls(cardId);
  });

  document.addEventListener('pointermove', (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;

    // Alt suspends the grid for the rare pixel-exact tweak.
    const free = event.altKey;
    const current = getLayoutValue(dragState.cardId, dragState.key);
    let layoutValue: LayoutValue;

    if (dragState.mode === 'box') {
      // The width moves in whole grid steps from where it started (so the
      // untouched width stays reachable); landing back on it drops the edit.
      const travel = ((event.clientX - dragState.startX) / dragState.viewScale) * dragState.boxGain;
      const delta = free ? travel : Math.round(travel / GRID_STEP) * GRID_STEP;
      const w = delta === 0 ? dragState.originBoxW : Math.max(BOX_MIN_WIDTH, dragState.originW + delta);
      layoutValue = { ...current, w };
      if (w == null) delete layoutValue.w;
      hideGuides(dragState.canvas);
    } else if (dragState.mode === 'scale') {
      // Pull right/down to grow, left/up to shrink: the grabbed corner follows
      // the pointer. Measuring the travel against the corner's distance from
      // the point the element grows out of turns it into a factor on the scale
      // the drag started with — the usual centred element grows by twice the
      // travel, one pinned to a corner by exactly the travel. Each axis is
      // measured on its own: ↔ leaves scaleY alone and ↕ leaves scaleX, so an
      // element can be stretched out of its original proportions, while the
      // corner grip feeds both axes the same factor and keeps them.
      const { axis, originScaleX, originScaleY } = dragState;
      const travelX = (event.clientX - dragState.startX) / dragState.viewScale;
      const travelY = (event.clientY - dragState.startY) / dragState.viewScale;
      const growX = travelX / dragState.armX;
      const growY = travelY / dragState.armY;
      const grow = axis === 'both' ? (growX + growY) / 2 : axis === 'x' ? growX : growY;

      layoutValue = {
        ...current,
        x: dragState.originX,
        y: dragState.originY,
        scaleX: axis === 'y' ? originScaleX : fitScale(originScaleX * (1 + grow), free),
        scaleY: axis === 'x' ? originScaleY : fitScale(originScaleY * (1 + grow), free),
      };
      hideGuides(dragState.canvas);
    } else {
      const rawX = dragState.originX + (event.clientX - dragState.startX) / dragState.viewScale;
      const rawY = dragState.originY + (event.clientY - dragState.startY) / dragState.viewScale;

      if (free) {
        layoutValue = { ...current, x: rawX, y: rawY, scaleX: dragState.originScaleX, scaleY: dragState.originScaleY };
        hideGuides(dragState.canvas);
      } else {
        const snapX = snapOffset(rawX, dragState.baseX, dragState.width, dragState.frame.guidesX);
        const snapY = snapOffset(rawY, dragState.baseY, dragState.height, dragState.frame.guidesY);
        layoutValue = {
          ...current,
          x: snapX.offset,
          y: snapY.offset,
          scaleX: dragState.originScaleX,
          scaleY: dragState.originScaleY,
        };
        showGuides(dragState.canvas, dragState.frame, snapX.guide, snapY.guide);
      }
    }

    setLayoutValue(dragState.cardId, dragState.key, layoutValue);
    applyLayoutKey(dragState.cardId, dragState.key);
    updateCardControls(dragState.cardId);
  });

  document.addEventListener('pointerup', (event) => {
    if (dragState && event.pointerId === dragState.pointerId) finishDragging();
  });
  document.addEventListener('pointercancel', (event) => {
    if (dragState && event.pointerId === dragState.pointerId) finishDragging();
  });

  // Delete / Backspace removes the currently selected element and the arrow
  // keys nudge it by whole grid steps — unless the user is typing in a form
  // field, where those keys must edit text.
  document.addEventListener('keydown', (event) => {
    // event.code, not event.key: on a Ukrainian layout the Z key types «я».
    if ((event.metaKey || event.ctrlKey) && !event.altKey && (event.code === 'KeyZ' || event.code === 'KeyY')) {
      // inside a sidebar field the browser's own text undo applies
      if (isTypingTarget(event.target)) return;
      event.preventDefault();
      stepHistory(event.code === 'KeyY' || event.shiftKey);
      return;
    }

    const nudge = ARROW_NUDGE[event.key];
    if (event.key !== 'Delete' && event.key !== 'Backspace' && !nudge) return;
    if (!activeCardId) return;

    if (isTypingTarget(event.target)) return;

    const editor = cardEditors.get(activeCardId);
    const selected = editor?.canvas.querySelector<HTMLElement>('[data-tpl-edit-node].is-selected');
    const key = selected?.dataset.tplEditNode;
    if (!key) return;

    event.preventDefault();

    if (!nudge) {
      removeNode(activeCardId, key, 'keyboard');
      return;
    }

    recordHistory();
    const current = getLayoutValue(activeCardId, key);

    // Ctrl/Cmd turns the arrows into a resize: ←/→ stretch the width, ↑/↓ the
    // height (up grows it), one axis at a time and without touching the other.
    if (event.ctrlKey || event.metaKey) {
      const scaleStep = event.shiftKey ? SCALE_STEP * 4 : SCALE_STEP;
      setLayoutValue(activeCardId, key, {
        ...current,
        scaleX: nudge[0] ? fitScale(current.scaleX + nudge[0] * scaleStep, false) : current.scaleX,
        // ArrowUp points at -1 on the move grid; for a resize it means taller.
        scaleY: nudge[1] ? fitScale(current.scaleY - nudge[1] * scaleStep, false) : current.scaleY,
      });
      applyLayoutKey(activeCardId, key);
      updateCardControls(activeCardId);
      persistLayouts();
      trackTemplateEvent('card_element_transformed', {
        card_id: activeCardId,
        mode: 'scale',
        axis: nudge[0] ? 'x' : 'y',
      });
      return;
    }

    const step = event.shiftKey ? GRID_STEP * 4 : GRID_STEP;
    setLayoutValue(activeCardId, key, {
      ...current,
      x: current.x + nudge[0] * step,
      y: current.y + nudge[1] * step,
    });
    applyLayoutKey(activeCardId, key);
    updateCardControls(activeCardId);
    persistLayouts();
    trackTemplateEvent('card_element_transformed', { card_id: activeCardId, mode: 'nudge' });
  });
}

// ---------- export (PNG download / clipboard copy) ----------
// Photo slots are optional: elements marked data-export-optional="photo"
// are placeholder-hints for the preview only. When no photo was uploaded
// they are dropped from the export clone, so the downloaded or copied PNG
// comes out without the placeholder (see the alert on /templates).
function exportFilter(node: Element): boolean {
  if (!(node instanceof HTMLElement)) return true;
  if (node.classList.contains('tpl-node-removed')) return false;
  if (node.dataset.exportOptional === 'photo') return !!state.photo;
  if (node.dataset.exportIgnore === 'true') return false;
  return true;
}

const timers: Record<string, number> = {};
function setActionTooltip(id: string, mode: 'cp' | 'dl', msg: string, ok: boolean): void {
  const selector = mode === 'cp' ? `[data-cp="${id}"]` : `[data-dl="${id}"]`;
  const btn = document.querySelector<HTMLElement>(selector);
  if (!btn) return;

  const baseAria = btn.dataset.baseAriaLabel ?? btn.getAttribute('aria-label') ?? '';
  btn.dataset.baseAriaLabel = baseAria;

  // Render the tooltip as a real element so a react-icons SVG can sit next to
  // the label — the CSS `::after` used before could only show plain text.
  let tip = btn.querySelector<HTMLElement>('.action-tooltip');
  if (!tip) {
    tip = document.createElement('span');
    tip.className = 'action-tooltip';
    tip.setAttribute('aria-hidden', 'true');
    btn.appendChild(tip);
  }
  tip.classList.toggle('action-tooltip--error', !ok);
  const iconMarkup = ok ? actionIcons.success : actionIcons.error;
  const iconWrap = document.createElement('span');
  iconWrap.className = 'action-tooltip-icon';
  iconWrap.setAttribute('aria-hidden', 'true');
  iconWrap.innerHTML = iconMarkup;
  const label = document.createElement('span');
  label.textContent = msg;
  tip.replaceChildren(iconWrap, label);

  btn.classList.add('action-tooltip-visible');
  btn.setAttribute('aria-label', msg);

  const timerKey = `action-tip-${mode}-${id}`;
  window.clearTimeout(timers[timerKey]);
  timers[timerKey] = window.setTimeout(() => {
    btn.classList.remove('action-tooltip-visible');
    if (baseAria) btn.setAttribute('aria-label', baseAria);
    else btn.removeAttribute('aria-label');
  }, 2500);
}

async function makeBlob(id: string): Promise<Blob> {
  const node = document.getElementById('vgx-' + id);
  if (!node) throw new Error('missing canvas: ' + id);
  // `.canvas--exporting` hides the editor chrome (drag rings, handles) for the
  // duration of the capture — the clone is taken from the live node, so the
  // class has to be on before nodeToBlob() reads it.
  node.classList.add('canvas--exporting');
  try {
    return await nodeToBlob(node, { pixelRatio: 1, filter: exportFilter });
  } finally {
    node.classList.remove('canvas--exporting');
  }
}

async function download(id: string): Promise<void> {
  try {
    const blob = await makeBlob(id);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `vg-${id}.png`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    setActionTooltip(id, 'dl', studioUi.actions.saved, true);
    trackTemplateEvent('template_export', { method: 'download', card_id: id, status: 'success' });
  } catch (e) {
    console.error(e);
    setActionTooltip(id, 'dl', studioUi.actions.saveError, false);
    trackTemplateEvent('template_export', { method: 'download', card_id: id, status: 'error' });
  }
}

async function copy(id: string): Promise<void> {
  try {
    // ClipboardItem accepts a Promise<Blob>, which keeps Safari's user-gesture
    // requirement satisfied while the image renders.
    const item = new ClipboardItem({ 'image/png': makeBlob(id) });
    await navigator.clipboard.write([item]);
    setActionTooltip(id, 'cp', studioUi.actions.copied, true);
    trackTemplateEvent('template_export', { method: 'copy', card_id: id, status: 'success' });
  } catch (e) {
    console.error(e);
    setActionTooltip(id, 'cp', studioUi.actions.copyError, false);
    trackTemplateEvent('template_export', { method: 'copy', card_id: id, status: 'error' });
  }
}

// ---------- mobile bottom drawer for the fields panel ----------
function bindDrawer(): void {
  const panel = document.getElementById('studio-panel');
  const toggle = document.getElementById('studio-drawer-toggle');
  const closeBtn = document.getElementById('studio-drawer-close');
  const backdrop = document.getElementById('studio-drawer-backdrop');
  if (!panel || !toggle || !backdrop) return;

  const setOpen = (open: boolean, source: 'toggle' | 'close' | 'backdrop' | 'escape' | 'breakpoint'): void => {
    if (open === drawerOpen) return;
    drawerOpen = open;
    panel.classList.toggle('open', open);
    backdrop.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
    // Freeze the page behind the drawer; harmless on desktop where the
    // drawer chrome is display:none and setOpen is never called.
    document.body.classList.toggle('drawer-locked', open);
    trackTemplateEvent('drawer_toggled', { open, source });
  };

  toggle.addEventListener('click', () => setOpen(!panel.classList.contains('open'), 'toggle'));
  closeBtn?.addEventListener('click', () => setOpen(false, 'close'));
  backdrop.addEventListener('click', () => setOpen(false, 'backdrop'));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panel.classList.contains('open')) setOpen(false, 'escape');
  });

  // If the viewport grows past the mobile breakpoint while the drawer is
  // open, reset so the desktop sidebar isn't left with a scroll-locked body.
  window.matchMedia('(min-width: 900.02px)').addEventListener('change', (e) => {
    if (e.matches) setOpen(false, 'breakpoint');
  });
}

// ---------- per-card post/story format toggle ----------
// Each canvas ships with an inline height of 1350 (post) or 1920 (story).
function nativeFormat(canvas: HTMLElement): CardFormat {
  return canvas.style.height.trim() === '1920px' ? 'story' : 'post';
}

function bindCardFormats(): void {
  document.querySelectorAll<HTMLElement>('.tpl').forEach((card) => {
    const canvas = card.querySelector<HTMLElement>('.canvas');
    const preview = card.querySelector<HTMLElement>('.tpl-preview');
    const cap = card.querySelector<HTMLElement>('.tpl-cap');
    const cardId = card.querySelector<HTMLElement>('[data-dl]')?.dataset.dl;
    if (!canvas || !preview || !cardId || !CANVAS_IDS.includes(cardId)) return;

    // Caption reads "ПОСТ · <NAME> · 1080×1350"; keep <NAME> to rebuild it
    // as the format flips (prefix + resolution become dynamic).
    const capParts = (cap?.textContent ?? '').split(' · ');
    const capName = capParts.length >= 3 ? capParts.slice(1, -1).join(' · ') : '';

    const native = nativeFormat(canvas);

    const group = document.createElement('div');
    group.className = 'tpl-format';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', studioUi.actions.formatGroupAriaLabel);

    const buttons = {} as Record<CardFormat, HTMLButtonElement>;
    (['post', 'story'] as CardFormat[]).forEach((fmt) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tpl-format-btn';
      btn.dataset.formatBtn = fmt;
      btn.textContent = fmt === 'post' ? studioUi.actions.formatPostLabel : studioUi.actions.formatStoryLabel;
      buttons[fmt] = btn;
      group.append(btn);
    });
    card.prepend(group);

    const apply = (fmt: CardFormat, save: boolean): void => {
      const previous = cardFormats[cardId] ?? native;
      const dims = FORMAT_DIMS[fmt];
      canvas.style.height = dims.canvas + 'px';
      preview.style.height = dims.preview + 'px';
      applyPhotoSizing(canvas);
      // The element the toolbar sits on has just moved with the canvas.
      if (activeCardId === cardId) placeChrome(cardId);
      if (cap && capName) cap.textContent = `${FORMAT_META[fmt].label} · ${capName} · ${FORMAT_META[fmt].res}`;
      for (const key of ['post', 'story'] as CardFormat[]) {
        const active = key === fmt;
        buttons[key].classList.toggle('is-active', active);
        buttons[key].setAttribute('aria-pressed', String(active));
      }
      // Only store a divergence from the card's native format.
      if (fmt === native) delete cardFormats[cardId];
      else cardFormats[cardId] = fmt;
      if (save) persistFormats();
      if (save && fmt !== previous) {
        trackTemplateEvent('card_format_changed', {
          card_id: cardId,
          format: fmt,
        });
      }
    };

    buttons.post.addEventListener('click', () => apply('post', true));
    buttons.story.addEventListener('click', () => apply('story', true));

    // Let resetAll() snap this card back to its native format without saving.
    formatResetters.push(() => apply(native, false));

    apply(cardFormats[cardId] ?? native, false);
  });
}

// ---------- desktop panel offset ----------
// Publish the sticky header's live height so the fixed sidebar can sit right
// below it and size its own scroll area (see .studio-panel in vg.css).
function bindStudioLayout(): void {
  const header = document.querySelector<HTMLElement>('.site-header');
  if (!header) return;
  const setVar = (): void => {
    const h = Math.round(header.getBoundingClientRect().height);
    document.documentElement.style.setProperty('--studio-header-h', `${h}px`);
  };
  setVar();
  window.addEventListener('resize', () => {
    setVar();
    // A re-laid-out gallery moves the element the toolbar is parked on.
    if (activeCardId) placeChrome(activeCardId);
  });
}

// ---------- panel field → canvas highlight ----------
// Focusing (or hovering) a control in the fields panel rings every canvas
// element it drives, so the editor can see where that content will change.
// Selectors are scoped to `.gallery` so the panel's own preview figures
// (which reuse the same data-bind roles) are never lit up.
const FIELD_HIGHLIGHT: Record<string, string> = {
  'tpl-titleMain': '[data-bind="titleMain"]',
  'tpl-titleAccent': '[data-bind="titleAccent"]',
  'tpl-desc': '[data-bind="desc"]',
  'tpl-goal': '[data-bind="goalFmt"]',
  'tpl-raised': '[data-bind="raisedFmt"]',
};

function highlightSelectorFor(el: HTMLElement): string | null {
  const labelRole = el.dataset.labelInput;
  if (labelRole && LABEL_ROLES.includes(labelRole)) return `[data-label="${labelRole}"]`;
  if (el.id && FIELD_HIGHLIGHT[el.id]) return FIELD_HIGHLIGHT[el.id];
  if (el.id === 'tpl-photo-clear' || el.closest('#tpl-photo-drop')) {
    return '[data-export-optional="photo"],[data-photo],[data-nophoto]';
  }
  return null;
}

let activeHighlight: string | null = null;

function applyBindHighlight(selector: string | null): void {
  if (selector === activeHighlight) return;
  document.querySelectorAll<HTMLElement>('.tpl-bind-highlight').forEach((el) => el.classList.remove('tpl-bind-highlight'));
  activeHighlight = selector;
  if (!selector) return;
  // Scope every comma-separated part to `.gallery` so a multi-selector
  // (e.g. the photo slots) can't leak past the canvases.
  const scoped = selector
    .split(',')
    .map((part) => '.gallery ' + part.trim())
    .join(',');
  document.querySelectorAll<HTMLElement>(scoped).forEach((el) => el.classList.add('tpl-bind-highlight'));
}

// Resolve any event bubbling from labels / wrappers back to the studio control
// that owns the matching canvas content.
const HIGHLIGHT_CONTROL_SELECTOR =
  '[data-label-input], #tpl-titleMain, #tpl-titleAccent, #tpl-desc, #tpl-goal, #tpl-raised, #tpl-photo, #tpl-photo-drop, #tpl-photo-clear';

function highlightTargetFor(el: HTMLElement): HTMLElement | null {
  const direct = el.closest<HTMLElement>(HIGHLIGHT_CONTROL_SELECTOR);
  if (direct) return direct;

  const field = el.closest<HTMLElement>('.field');
  if (field) {
    const control = field.querySelector<HTMLElement>(HIGHLIGHT_CONTROL_SELECTOR);
    if (control) return control;
  }

  const photoPanel = el.closest<HTMLElement>('.panel-photo');
  if (photoPanel) {
    return photoPanel.querySelector<HTMLElement>('#tpl-photo-clear, #tpl-photo-drop, #tpl-photo');
  }

  return null;
}

function bindFocusHighlight(): void {
  const panel = document.getElementById('studio-panel');
  if (!panel) return;

  // Focus wins over hover: once a field is focused its highlight stays put
  // even as the pointer drifts across other rows.
  let focusLocked = false;

  panel.addEventListener('focusin', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const selector = highlightSelectorFor(highlightTargetFor(target) ?? target);
    focusLocked = !!selector;
    applyBindHighlight(selector);
  });
  panel.addEventListener('focusout', (event) => {
    const next = event.relatedTarget;
    if (next instanceof HTMLElement && panel.contains(next)) {
      const selector = highlightSelectorFor(highlightTargetFor(next) ?? next);
      focusLocked = !!selector;
      applyBindHighlight(selector);
      return;
    }
    focusLocked = false;
    applyBindHighlight(null);
  });

  panel.addEventListener('pointerover', (event) => {
    if (focusLocked) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const field = highlightTargetFor(target);
    applyBindHighlight(field ? highlightSelectorFor(field) : null);
  });
  panel.addEventListener('pointerleave', () => {
    if (!focusLocked) applyBindHighlight(null);
  });
}

// ---------- global reset (header «Скинути все») ----------
// A single button in the site header that appears the moment the studio
// diverges from its pristine seed — an edited field, a recoloured swatch, a
// moved/removed element, or a flipped post/story format — and wipes every
// override back to that seed in one click.
function fieldsMatchSeed(): boolean {
  return (
    state.titleMain === SEED.titleMain &&
    state.titleAccent === SEED.titleAccent &&
    state.desc === SEED.desc &&
    Number(state.goal) === Number(SEED.goal) &&
    Number(state.raised) === Number(SEED.raised) &&
    state.photo === SEED.photo &&
    state.photoFit === SEED.photoFit &&
    COLOR_ROLES.every((role) => state.colors[role] === SEED.colors[role]) &&
    LABEL_ROLES.every((role) => state.labels[role] === SEED.labels[role])
  );
}

function hasAnyChanges(): boolean {
  return (
    Object.keys(editLayouts).length > 0 ||
    Object.keys(removedNodes).length > 0 ||
    Object.keys(cardFormats).length > 0 ||
    !fieldsMatchSeed()
  );
}

function updateGlobalReset(): void {
  if (globalResetBtn) globalResetBtn.hidden = !hasAnyChanges();
}

// Push the current `state` back into every panel control after a reset.
function syncPanelInputs(): void {
  const fields: [string, keyof State][] = [
    ['tpl-titleMain', 'titleMain'],
    ['tpl-titleAccent', 'titleAccent'],
    ['tpl-desc', 'desc'],
    ['tpl-goal', 'goal'],
    ['tpl-raised', 'raised'],
  ];
  for (const [id, key] of fields) {
    const el = document.getElementById(id) as FieldEl | null;
    if (el) {
      const value = state[key];
      el.value = value == null ? '' : String(value);
    }
  }
  document.querySelectorAll<HTMLInputElement>('[data-color]').forEach((inp) => {
    const role = inp.dataset.color;
    if (role && state.colors[role]) inp.value = state.colors[role];
  });
  document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-label-input]').forEach((inp) => {
    const role = inp.dataset.labelInput;
    if (role && state.labels[role] != null) inp.value = state.labels[role];
  });
}

function resetAll(): void {
  if (!hasAnyChanges()) return;

  const wasEditing = activeCardId;

  // 1. Restore every in-memory store to the pristine seed / defaults.
  state = { ...SEED, colors: { ...SEED.colors }, labels: { ...SEED.labels } };
  editLayouts = {};
  removedNodes = {};
  cardFormats = {};
  clearHistory();

  // 2. Drop the persisted overrides so a reload stays reset.
  [STORAGE_KEY, LAYOUT_STORAGE_KEY, REMOVED_STORAGE_KEY, FORMAT_STORAGE_KEY].forEach((key) => {
    try {
      localStorage.removeItem(key);
    } catch {
      /* storage may be unavailable — degrade silently */
    }
  });

  // 3. Leave edit mode (also clears any selection / in-flight drag).
  if (wasEditing) setCardEditing(wasEditing, false);

  // 4. Re-sync the panel controls and repaint the canvases.
  syncPanelInputs();
  formatResetters.forEach((reset) => reset());
  cardEditors.forEach((_editor, cardId) => {
    applyCardLayout(cardId);
    applyRemovedState(cardId);
    updateCardControls(cardId);
  });
  applyColors();
  render();

  updateGlobalReset();
  trackTemplateEvent('studio_reset_all');
}

function bindGlobalReset(): void {
  globalResetBtn = document.getElementById('tpl-global-reset') as HTMLButtonElement | null;
  if (!globalResetBtn) return;
  setButtonLabel(globalResetBtn, actionIcons.reset, studioUi.actions.resetAll);
  globalResetBtn.addEventListener('click', resetAll);
  updateGlobalReset();
}

function bindActions(): void {
  document.querySelectorAll<HTMLElement>('[data-dl]').forEach((btn) => {
    const id = btn.dataset.dl;
    setButtonLabel(btn, actionIcons.download, studioUi.actions.download);
    if (id) btn.addEventListener('click', () => download(id));
  });
  document.querySelectorAll<HTMLElement>('[data-cp]').forEach((btn) => {
    const id = btn.dataset.cp;
    setButtonLabel(btn, actionIcons.copy, studioUi.actions.copy);
    if (id) btn.addEventListener('click', () => copy(id));
  });
}

function init(): void {
  bindField('tpl-titleMain', 'titleMain');
  bindField('tpl-titleAccent', 'titleAccent');
  bindField('tpl-desc', 'desc');
  bindField('tpl-goal', 'goal', true);
  bindField('tpl-raised', 'raised', true);
  bindImage('tpl-photo', 'tpl-photo-clear');
  bindPhotoFit();
  bindColors();
  bindLabels();
  bindActions();
  bindCardLikes();
  bindCardFormats();
  bindCardEditors();
  bindFocusHighlight();
  bindDrawer();
  bindStudioLayout();
  bindGlobalReset();
  render();
  applyColors();
  trackTemplateEvent('studio_loaded', { templates_count: CANVAS_IDS.length });
  // keep CANVAS_IDS referenced for clarity / future validation
  void CANVAS_IDS;
}

init();
