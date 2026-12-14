import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ENV_FILE_NAME = ".dsh.env";
const API_KEY_NAME = "DEEPSEEK_API_KEY";
const SERPER_API_KEY_NAME = "SERPER_API_KEY";
const FIRECRAWL_API_KEY_NAME = "FIRECRAWL_API_KEY";
const SEARCH_PROVIDER_NAME = "SEARCH_PROVIDER";

export interface DshEnvResult {
  apiKey?: string;
  serperApiKey?: string;
  firecrawlApiKey?: string;
  searchProvider?: string;
  warnings: string[];
}

/** 只保留 Key 前 6 位，其余内容用于替换日志中的完整值。 */
export function redactApiKey(text: string, apiKey: string | undefined): string {
  if (!apiKey) return text;
  const masked = apiKey.length > 6 ? `${apiKey.slice(0, 6)}***` : "***";
  return text.split(apiKey).join(masked);
}

function parseEnvValue(content: string, expectedName: string): string | undefined {
  let result: string | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator < 0) continue;
    if (line.slice(0, separator).trim() !== expectedName) continue;

    const value = line.slice(separator + 1).trim();
    if (!value) continue;
    result = value.replace(/^(['"])(.*)\1$/, "$2");
  }
  return result;
}

/** 环境变量为空时读取 ~/.dsh.env 中受支持的配置项。 */
export async function loadDshEnv(
  envPath = path.join(os.homedir(), ENV_FILE_NAME),
): Promise<DshEnvResult> {
  const existingApiKey = process.env[API_KEY_NAME]?.trim();
  const existingSerperApiKey = process.env[SERPER_API_KEY_NAME]?.trim();
  const existingFirecrawlApiKey = process.env[FIRECRAWL_API_KEY_NAME]?.trim();
  const existingSearchProvider = process.env[SEARCH_PROVIDER_NAME]?.trim();

  try {
    const fileStat = await stat(envPath);
    const warnings =
      (fileStat.mode & 0o044) !== 0
        ? [`warning: ${envPath} 权限过宽，请执行 chmod 600 ${envPath}`]
        : [];
    const content = await readFile(envPath, "utf8");
    return {
      apiKey: existingApiKey || parseEnvValue(content, API_KEY_NAME),
      serperApiKey:
        existingSerperApiKey || parseEnvValue(content, SERPER_API_KEY_NAME),
      firecrawlApiKey:
        existingFirecrawlApiKey || parseEnvValue(content, FIRECRAWL_API_KEY_NAME),
      searchProvider:
        existingSearchProvider || parseEnvValue(content, SEARCH_PROVIDER_NAME),
      warnings,
    };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return {
        apiKey: existingApiKey,
        serperApiKey: existingSerperApiKey,
        firecrawlApiKey: existingFirecrawlApiKey,
        searchProvider: existingSearchProvider,
        warnings: [],
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      apiKey: existingApiKey,
      serperApiKey: existingSerperApiKey,
      firecrawlApiKey: existingFirecrawlApiKey,
      searchProvider: existingSearchProvider,
      warnings: [`无法读取 ${envPath}：${message}`],
    };
  }
}

/** 将 ~/.dsh.env 的受支持配置写入当前进程环境。 */
export function applyDshEnv(result: DshEnvResult): void {
  if (result.apiKey) process.env[API_KEY_NAME] = result.apiKey;
  if (result.serperApiKey) process.env[SERPER_API_KEY_NAME] = result.serperApiKey;
  if (result.firecrawlApiKey) {
    process.env[FIRECRAWL_API_KEY_NAME] = result.firecrawlApiKey;
  }
  if (result.searchProvider) process.env[SEARCH_PROVIDER_NAME] = result.searchProvider;
}
