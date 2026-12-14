import { ToolRegistry } from "../src/core/tools/registry";
import { applyDshEnv, loadDshEnv } from "../src/core/config";
import { configuredWebSearchTool } from "../src/core/tools/websearch/provider";

const query = process.argv.slice(2).join(" ").trim();
if (!query) {
  process.stderr.write('用法：npx tsx scripts/try-search.ts "查询词"\n');
  process.exit(1);
}

const env = await loadDshEnv();
applyDshEnv(env);

const tools = new ToolRegistry().register(configuredWebSearchTool);
const result = await tools.invoke("web_search", {
  query,
  ori_question: query,
  count: 3,
  need_content: true,
});

process.stdout.write(`${result.ok ? result.output : `ok=false\n${result.output}`}\n`);
