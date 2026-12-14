import { applyDshEnv, loadDshEnv } from "../src/core/config";
import { firecrawlSearchTool } from "../src/core/tools/firecrawl/tools";
import { ToolRegistry } from "../src/core/tools/registry";

const query = process.argv.slice(2).join(" ").trim() || "OpenAI";
const env = await loadDshEnv();
applyDshEnv(env);

if (!process.env.FIRECRAWL_API_KEY) {
  process.stderr.write("FIRECRAWL_API_KEY 未配置，请写入 ~/.dsh.env\n");
  process.exit(1);
}

const result = await new ToolRegistry()
  .register(firecrawlSearchTool)
  .invoke("firecrawl_search", { query, count: 3, need_content: false });

process.stdout.write(`${result.ok ? result.output : `ok=false\n${result.output}`}\n`);
if (!result.ok) process.exitCode = 1;
