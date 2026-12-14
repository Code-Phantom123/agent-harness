/** 终端颜色码，只在 TTY 输出时启用。 */
export const ANSI = {
  cyan: "36",
  gray: "90",
  green: "32",
  red: "31",
  yellow: "33",
  boldCyan: "1;36",
} as const;

function characterWidth(character: string): number {
  const codePoint = character.codePointAt(0);
  if (codePoint === undefined || codePoint === 0) return 0;

  const isCombining =
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f);
  if (isCombining) return 0;

  const isWide =
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd);
  return isWide ? 2 : 1;
}

/** 计算文本在终端中的显示宽度，中文字符按两列处理。 */
export function textWidth(text: string): number {
  let width = 0;
  for (const character of text) {
    width += characterWidth(character);
  }
  return width;
}

/** 按终端宽度截断，并保留一个省略号列。 */
export function truncateText(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (textWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return "…";

  const limit = maxWidth - 1;
  let width = 0;
  let result = "";
  for (const character of text) {
    const nextWidth = characterWidth(character);
    if (width + nextWidth > limit) break;
    result += character;
    width += nextWidth;
  }
  return `${result}…`;
}

/** 按显示宽度逐字符换行，保留原始换行。 */
export function wrapText(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [text];

  const output: string[] = [];
  for (const logicalLine of text.split("\n")) {
    if (logicalLine === "") {
      output.push("");
      continue;
    }
    if (/^\s*https?:\/\/\S+\s*$/.test(logicalLine)) {
      output.push(logicalLine);
      continue;
    }

    let line = "";
    let width = 0;
    for (const character of logicalLine) {
      const nextWidth = characterWidth(character);
      if (width > 0 && width + nextWidth > maxWidth) {
        output.push(line);
        line = "";
        width = 0;
      }
      line += character;
      width += nextWidth;
    }
    output.push(line);
  }
  return output;
}

/** 所有界面行输出的统一入口；数组中的空字符串会保留为空行。 */
export function writeLines(lines: string[]): void {
  const normalizedLines =
    process.stdout.isTTY === true
      ? lines
      : lines.map((line) => line.replace(/\r/g, ""));
  process.stdout.write(normalizedLines.join("\n") + "\n");
}

/** 统一终端渲染入口，业务层不得直接写 stdout。 */
export class Renderer {
  constructor(
    private readonly stream: NodeJS.WriteStream = process.stdout,
    private readonly forceColor?: boolean,
  ) {}

  get colorEnabled(): boolean {
    return this.forceColor ?? this.stream.isTTY === true;
  }

  get columns(): number {
    return Math.max(1, this.stream.columns ?? 80);
  }

  line(text = ""): void {
    writeLines([text]);
  }

  lines(lines: readonly string[]): void {
    writeLines([...lines]);
  }

  clearLine(): void {
    if (process.stdout.isTTY === true) writeLines(["\r\x1b[2K"]);
  }

  separator(): void {
    this.line("━".repeat(this.columns));
  }

  color(text: string, code: string): string {
    return this.colorEnabled ? `\x1b[${code}m${text}\x1b[0m` : text;
  }

  truncate(text: string): string {
    return truncateText(text, this.columns);
  }

  wrap(text: string): string[] {
    return wrapText(text, this.columns);
  }
}

/** 创建默认渲染器。 */
export function createRenderer(stream: NodeJS.WriteStream = process.stdout): Renderer {
  return new Renderer(stream);
}
