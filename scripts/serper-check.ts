import { applyDshEnv, loadDshEnv } from "../src/core/config";
import { ToolRegistry } from "../src/core/tools/registry";
import { serperSearchTool } from "../src/core/tools/serper/tools";

const query = process.argv.slice(2).join(" ").trim() || "OpenAI";
const env = await loadDshEnv();
applyDshEnv(env);

if (!process.env.SERPER_API_KEY) {
  process.stderr.write("SERPER_API_KEY 未配置，请写入 ~/.dsh.env\n");
  process.exit(1);
}

const result = await new ToolRegistry()
  .register(serperSearchTool)
  .invoke("serper_search", { query, count: 3 });

process.stdout.write(`${result.ok ? result.output : `ok=false\n${result.output}`}\n`);
if (!result.ok) process.exitCode = 1;
