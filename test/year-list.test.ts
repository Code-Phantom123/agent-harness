import { describe, expect, it } from "vitest";
import {
  formatYearList,
  type ToolTrace,
} from "../src/core/agent-loop";

describe("近 N 年列表", () => {
  it("按当前年份倒序输出逐年人数和链接", () => {
    const now = new Date();
    const end = now.getFullYear() + (now.getMonth() >= 9 ? 1 : 0);
    const task = "近五年考公人数列表";
    const traces: ToolTrace[] = [];
    for (let year = end; year > end - 5; year -= 1) {
      traces.push({
        name: "deepseek_search",
        args: {
          query: `${year}年度国考报名人数 after:${year - 1}-01-01 before:${year}-01-01`,
        },
        ok: true,
        output: [
          `1. ${year} 国考报名人数 —— https://example.com/${year}`,
          "   rerank_score=1.8 authority=3 date=null 等级=body 优质",
          `   正文摘要：${year}年度国考报名人数为${year - 1900}万。`,
        ].join("\n"),
        durationMs: 10,
      });
    }

    const output = formatYearList(traces, task);
    const yearLines = output.split("\n").filter((line) => /^\d+\. 20\d{2}：/.test(line));
    expect(yearLines).toHaveLength(5);
    expect(yearLines[0]).toContain(`${end}：${end - 1900}万`);
    expect(yearLines[4]).toContain(`${end - 4}：${end - 4 - 1900}万`);
    expect(output).toContain(`https://example.com/${end}`);
  });

  it("缺失年份明确写未检索到，不省略行", () => {
    const now = new Date();
    const end = now.getFullYear() + (now.getMonth() >= 9 ? 1 : 0);
    const output = formatYearList([], "近五年考公人数列表");
    const yearLines = output.split("\n").filter((line) => /^\d+\. 20\d{2}：/.test(line));
    expect(yearLines).toHaveLength(5);
    expect(yearLines[0]).toContain(`${end}：未检索到可靠数据`);
    expect(yearLines[4]).toContain(`${end - 4}：未检索到可靠数据`);
  });
});
