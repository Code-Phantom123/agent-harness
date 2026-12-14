import type { Tool } from "./registry";
import { officialFetchTextTool } from "./deepseek/tools";
import { configuredWebSearchTool } from "./websearch/provider";

/** 最小工具一：回声。用来验证循环能正确把工具结果回填进消息序列。 */
export const echoTool: Tool = {
  spec: {
    name: "echo",
    description: "原样返回传入的文本，用于连通性验证",
    required: ["text"],
  },
  async run(args) {
    return String(args.text);
  },
};

/** 兼容旧工具名，执行体固定走 DeepSeek 官方 Fetch。 */
export const fetchTextTool: Tool = officialFetchTextTool;

/** 兼容旧工具名，执行体由当前搜索 Provider 决定。 */
export const webSearchTool: Tool = configuredWebSearchTool;
