import { echoTool, fetchTextTool } from "../tools/builtin";
import {
  extractNumbersTool,
  fetchArticleTool,
  listAnnouncementsTool,
} from "../tools/official";
import {
  deepseekFetchTool,
  deepseekSearchTool,
} from "../tools/deepseek/tools";
import { deepseekImageSearchTool } from "../tools/deepseek/image";
import { resolveWebSearchTool } from "../tools/websearch/provider";
import type { Plugin, PresetSpec } from "./types";

/** 将已有的 echo 工具包装成插件。 */
export const echoPlugin: Plugin = {
  meta: {
    name: "echo",
    version: "0.1.0",
    description: "提供结果回填与连通性验证能力",
    requires: [],
  },
  setup(context) {
    context.registerTool(echoTool.spec, (args) => echoTool.run(args));
  },
};

/** 将已有的 fetch_text 工具包装成插件。 */
export const fetchTextPlugin: Plugin = {
  meta: {
    name: "fetch_text",
    version: "0.1.0",
    description: "抓取网页正文摘要",
    requires: [],
  },
  setup(context) {
    context.registerTool(fetchTextTool.spec, (args, signal) =>
      fetchTextTool.run(args, signal),
    );
  },
};

/** 官方公告检索、正文抓取和数字抽取必须由模型分步编排。 */
export const officialSourcesPlugin: Plugin = {
  meta: {
    name: "official_sources",
    version: "0.1.0",
    description: "提供官方公告候选、正文和数字抽取工具",
    requires: [],
  },
  setup(context) {
    for (const tool of [listAnnouncementsTool, fetchArticleTool, extractNumbersTool]) {
      context.registerTool(tool.spec, (args, signal) => tool.run(args, signal));
    }
  },
};

/** web_search 根据配置在 DeepSeek、Serper 与 Firecrawl 之间切换。 */
export const webSearchPlugin: Plugin = {
  meta: {
    name: "web_search",
    version: "0.1.0",
    description: "提供可切换的联网搜索",
    requires: [],
  },
  setup(context) {
    const selection = resolveWebSearchTool(context.options.provider);
    context.registerTool(
      {
        ...selection.tool.spec,
        name: "web_search",
        description: `联网搜索（当前：${selection.label}）`,
      },
      (args, signal) => selection.tool.run(args, signal),
    );
  },
};

/** DeepSeek 官方搜索与正文抓取的新工具名称。 */
export const deepseekToolsPlugin: Plugin = {
  meta: {
    name: "deepseek_tools",
    version: "0.1.0",
    description: "DeepSeek 官方 Search / Fetch / 图片搜索工具",
    requires: [],
  },
  setup(context) {
    context.registerTool(deepseekSearchTool.spec, (args, signal) =>
      deepseekSearchTool.run(args, signal),
    );
    context.registerTool(deepseekFetchTool.spec, (args, signal) =>
      deepseekFetchTool.run(args, signal),
    );
    context.registerTool(deepseekImageSearchTool.spec, (args, signal) =>
      deepseekImageSearchTool.run(args, signal),
    );
  },
};

/** 默认宿主可注册的全部内置插件。 */
export const plugins: readonly Plugin[] = [
  echoPlugin,
  fetchTextPlugin,
  deepseekToolsPlugin,
  officialSourcesPlugin,
  webSearchPlugin,
];

/** 内置 preset；声明顺序决定插件装配顺序。 */
export const presets: Record<string, PresetSpec> = {
  minimal: {
    name: "minimal",
    plugins: [{ name: "echo" }],
    providers: [],
  },
  "web-research": {
    name: "web-research",
    plugins: [
      { name: "echo" },
      { name: "fetch_text" },
      { name: "deepseek_tools" },
      { name: "web_search", options: {} },
    ],
    providers: ["deepseek"],
    maxToolCalls: 40,
    systemPrompt:
      "根据用户当前任务自行制定步骤，并只注册使用与任务相关的工具。" +
      "需要实时信息时先搜索，再按需抓取正文；不要依赖固定领域、固定网站或预先假设的题型。" +
      "不要重复相同查询；证据足够或预算不足时直接给出完整、符合用户格式要求的答案。" +
      "事实必须来自工具结果或对话中已有的可靠信息，不要臆造缺失内容。",
  },
};
