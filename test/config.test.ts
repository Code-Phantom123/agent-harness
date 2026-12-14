import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadDshEnv } from "../src/core/config";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("loadDshEnv", () => {
  it("读取受支持的模型与搜索配置，并对过宽权限给出 warning", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    vi.stubEnv("SERPER_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("SEARCH_PROVIDER", "");
    const directory = await mkdtemp(path.join(os.tmpdir(), "dsh-env-test-"));
    const envPath = path.join(directory, ".dsh.env");
    const testKey = "sk-test-not-real-123";
    const testSerperKey = "serper-test-not-real-456";
    const testFirecrawlKey = "fc-test-not-real-789";
    try {
      await writeFile(
        envPath,
        [
          "# 注释",
          "",
          "OTHER_VALUE=ignored",
          `DEEPSEEK_API_KEY=${testKey}`,
          `SERPER_API_KEY=${testSerperKey}`,
          `FIRECRAWL_API_KEY=${testFirecrawlKey}`,
          "SEARCH_PROVIDER=firecrawl",
        ].join("\n"),
        { mode: 0o600 },
      );
      await chmod(envPath, 0o644);

      const result = await loadDshEnv(envPath);
      expect(result.apiKey).toBe(testKey);
      expect(result.serperApiKey).toBe(testSerperKey);
      expect(result.firecrawlApiKey).toBe(testFirecrawlKey);
      expect(result.searchProvider).toBe("firecrawl");
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("chmod 600");
      expect(process.env.OTHER_VALUE).toBeUndefined();
      expect(result.warnings[0]).not.toContain(testKey);
      expect(result.warnings[0]).not.toContain(testSerperKey);
      expect(result.warnings[0]).not.toContain(testFirecrawlKey);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
