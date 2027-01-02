/**
 * DeepSeek footer helpers and custom footer wrapper.
 *
 * Files under extensions/lib are inert until imported. Host packages are only
 * loaded inside loadHostFooterModules(), so pure helpers stay testable.
 */

const BALANCE_SEPARATOR = "  ";
const MIN_BALANCE_COLUMNS = 12;
const DEFAULT_ELLIPSIS = "...";
const TAB_WIDTH = 3;
const ANSI_RESET_RE = /\x1b\[(?:0|22|39|49)(?:;[0-9]+)*m/;
const COMBINING_MARK_RE = /\p{Mark}/u;

export interface TextWidthUtils {
  visibleWidth(text: string): number;
  truncateToWidth(text: string, maxWidth: number, ellipsis?: string): string;
}

export interface FooterBaseComponent {
  render(width: number): string[];
  setSession?(session: unknown): void;
  setAutoCompactEnabled?(enabled: boolean): void;
  invalidate?(): void;
  dispose?(): void;
}

export interface FooterModules {
  FooterComponent: new (session: unknown, footerData: unknown) => FooterBaseComponent;
  visibleWidth: (text: string) => number;
  truncateToWidth: (text: string, maxWidth: number, ellipsis?: string) => string;
}

export interface ExtensionContextLike {
  sessionManager?: unknown;
  model?: { id?: string; provider?: string } | undefined;
  thinkingLevel?: string;
  getContextUsage?: () => unknown;
}

function ansiSequenceLengthAt(text: string, pos: number): number {
  if (text.charCodeAt(pos) !== 0x1b) return 0;
  const next = text[pos + 1];
  if (next === "[") {
    for (let i = pos + 2; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) return i + 1 - pos;
    }
    return 0;
  }
  if (next === "]" || next === "_") {
    for (let i = pos + 2; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 0x07) return i + 1 - pos;
      if (code === 0x1b && text[i + 1] === "\\") return i + 2 - pos;
    }
    return 0;
  }
  return 0;
}

interface VisibleScan {
  visible: string;
  rawIndexByVisible: number[];
  rawEndByVisible: number[];
}

function scanVisible(line: string): VisibleScan {
  let visible = "";
  const rawIndexByVisible: number[] = [];
  const rawEndByVisible: number[] = [];
  let i = 0;
  while (i < line.length) {
    if (line.charCodeAt(i) === 0x1b) {
      const length = ansiSequenceLengthAt(line, i);
      if (length > 0) {
        i += length;
        continue;
      }
    }
    visible += line[i];
    rawIndexByVisible.push(i);
    rawEndByVisible.push(i + 1);
    i++;
  }
  return { visible, rawIndexByVisible, rawEndByVisible };
}

function rawIndexFor(scan: VisibleScan, visibleIndex: number, lineLength: number): number {
  if (visibleIndex < scan.rawIndexByVisible.length) return scan.rawIndexByVisible[visibleIndex];
  return lineLength;
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  );
}

function fallbackCharWidth(char: string): number {
  const codePoint = char.codePointAt(0) ?? 0;
  if (codePoint === 0x09) return TAB_WIDTH;
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (COMBINING_MARK_RE.test(char)) return 0;
  return isWideCodePoint(codePoint) ? 2 : 1;
}

function defaultVisibleWidth(text: string): number {
  const scan = scanVisible(text);
  let width = 0;
  for (const char of scan.visible) width += fallbackCharWidth(char);
  return width;
}

function defaultTruncateToWidth(
  text: string,
  maxWidth: number,
  ellipsis: string = DEFAULT_ELLIPSIS,
): string {
  if (maxWidth <= 0) return "";
  if (defaultVisibleWidth(text) <= maxWidth) return text;
  const ellipsisWidth = defaultVisibleWidth(ellipsis);
  if (ellipsisWidth >= maxWidth) {
    let out = "";
    let used = 0;
    for (const char of ellipsis) {
      const width = fallbackCharWidth(char);
      if (used + width > maxWidth) break;
      out += char;
      used += width;
    }
    return out;
  }
  const targetWidth = maxWidth - ellipsisWidth;
  let out = "";
  let used = 0;
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const length = ansiSequenceLengthAt(text, i);
      if (length > 0) {
        out += text.slice(i, i + length);
        i += length;
        continue;
      }
    }
    const char = String.fromCodePoint(text.codePointAt(i) ?? 0);
    const width = fallbackCharWidth(char);
    if (used + width > targetWidth) break;
    out += char;
    used += width;
    i += char.length;
  }
  return out + ellipsis;
}

const DEFAULT_TEXT_UTILS: TextWidthUtils = {
  visibleWidth: defaultVisibleWidth,
  truncateToWidth: defaultTruncateToWidth,
};

function ansiOnly(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const length = ansiSequenceLengthAt(text, i);
      if (length > 0) {
        out += text.slice(i, i + length);
        i += length;
        continue;
      }
    }
    i++;
  }
  return out;
}

export function injectBalanceIntoStatsLine(
  line: string,
  balanceText: string,
  modelId: string,
  provider: string | undefined,
  width: number,
  themeFgDim: (text: string) => string,
  utils: TextWidthUtils = DEFAULT_TEXT_UTILS,
): string {
  if (!line || !balanceText || !modelId) return line;
  if (!Number.isFinite(width) || width <= 0) return line;

  const scan = scanVisible(line);
  const visible = scan.visible;
  const modelIndex = visible.lastIndexOf(modelId);
  if (modelIndex < 0) return line;

  let blockStartVis = modelIndex;
  if (provider) {
    const prefix = `(${provider}) `;
    if (visible.slice(0, modelIndex).endsWith(prefix)) blockStartVis = modelIndex - prefix.length;
  }

  let paddingStartVis = blockStartVis;
  while (paddingStartVis > 0 && visible[paddingStartVis - 1] === " ") paddingStartVis--;
  const paddingWidth = blockStartVis - paddingStartVis;
  if (paddingWidth <= 0) return line;

  const separatorWidth = utils.visibleWidth(BALANCE_SEPARATOR);
  const fullInsertWidth = utils.visibleWidth(balanceText) + separatorWidth;
  let insertText: string;
  let insertWidth: number;
  if (fullInsertWidth <= paddingWidth) {
    insertText = balanceText + BALANCE_SEPARATOR;
    insertWidth = fullInsertWidth;
  } else {
    const availableForBalance = paddingWidth - separatorWidth;
    if (availableForBalance < MIN_BALANCE_COLUMNS) return line;
    const truncated = utils.truncateToWidth(balanceText, availableForBalance, DEFAULT_ELLIPSIS);
    const truncatedWidth = utils.visibleWidth(truncated);
    if (truncatedWidth <= 0) return line;
    insertText = truncated + BALANCE_SEPARATOR;
    insertWidth = truncatedWidth + separatorWidth;
  }

  const keptPadding = Math.max(0, paddingWidth - insertWidth);
  const rawPaddingStart = rawIndexFor(scan, paddingStartVis, line.length);
  const rawInsertAt = rawIndexFor(scan, paddingStartVis + keptPadding, line.length);
  const rawBlockStart = rawIndexFor(scan, blockStartVis, line.length);
  if (rawPaddingStart > rawBlockStart || rawInsertAt > rawBlockStart) return line;

  const stylePrefixRawEnd =
    paddingStartVis > 0 ? scan.rawEndByVisible[paddingStartVis - 1] : 0;
  const stylePrefix = line.slice(stylePrefixRawEnd, rawPaddingStart);
  const preservedAnsi = ansiOnly(line.slice(rawInsertAt, rawBlockStart));
  const styledInsert = themeFgDim(insertText);
  const reopenStyle = ANSI_RESET_RE.test(styledInsert) ? stylePrefix : "";

  return (
    line.slice(0, rawInsertAt) +
    styledInsert +
    reopenStyle +
    preservedAnsi +
    line.slice(rawBlockStart)
  );
}

export function createSessionFacade(getCtx: () => ExtensionContextLike | undefined) {
  const modelRuntime = { isUsingSubscription: () => false };
  return {
    get sessionManager() {
      return getCtx()?.sessionManager;
    },
    get model() {
      return getCtx()?.model;
    },
    get state() {
      const ctx = getCtx();
      return { model: ctx?.model, thinkingLevel: ctx?.thinkingLevel };
    },
    routedModel: undefined,
    getContextUsage: () => getCtx()?.getContextUsage?.(),
    modelRuntime,
  };
}

export interface DeepseekFooterOptions {
  base: FooterBaseComponent;
  getBalanceText: () => string | undefined;
  getModelId: () => string | undefined;
  getProvider: () => string | undefined;
  themeFgDim: (text: string) => string;
  utils: TextWidthUtils;
}

export class DeepseekFooterComponent implements FooterBaseComponent {
  private readonly options: DeepseekFooterOptions;

  constructor(options: DeepseekFooterOptions) {
    this.options = options;
  }

  render(width: number): string[] {
    const lines = this.options.base.render(width);
    const balanceText = this.options.getBalanceText();
    const modelId = this.options.getModelId();
    if (!balanceText || !modelId || lines.length < 2) return lines;
    const out = lines.slice();
    out[1] = injectBalanceIntoStatsLine(
      lines[1],
      balanceText,
      modelId,
      this.options.getProvider(),
      width,
      this.options.themeFgDim,
      this.options.utils,
    );
    return out;
  }

  setSession(session: unknown): void {
    this.options.base.setSession?.(session);
  }

  setAutoCompactEnabled(enabled: boolean): void {
    this.options.base.setAutoCompactEnabled?.(enabled);
  }

  invalidate(): void {
    this.options.base.invalidate?.();
  }

  dispose(): void {
    this.options.base.dispose?.();
  }
}

export async function loadHostFooterModules(): Promise<FooterModules> {
  const codingAgent = (await import("@earendil-works/pi-coding-agent")) as {
    FooterComponent?: unknown;
  };
  const tui = (await import("@earendil-works/pi-tui")) as {
    visibleWidth?: unknown;
    truncateToWidth?: unknown;
  };
  if (
    typeof codingAgent.FooterComponent !== "function" ||
    typeof tui.visibleWidth !== "function" ||
    typeof tui.truncateToWidth !== "function"
  ) {
    throw new Error("host footer exports unavailable");
  }
  return {
    FooterComponent: codingAgent.FooterComponent as FooterModules["FooterComponent"],
    visibleWidth: tui.visibleWidth as FooterModules["visibleWidth"],
    truncateToWidth: tui.truncateToWidth as FooterModules["truncateToWidth"],
  };
}
