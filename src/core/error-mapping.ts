/** LLM API 错误使用独立映射，不覆盖网页抓取语义。 */
export function mapLlmError(status: number, body: string, model = "unknown"): string {
  if (status === 401 || status === 402 || status === 403) return "API 鉴权或额度异常";
  if (status === 429) return "请求过频，已重试";
  if (status >= 500) return "服务暂不可用，已切换";
  if (status === 400 && /tool_calls/i.test(body)) {
    return "历史会话不完整，已尝试修复，建议新建 session";
  }
  if (status === 400 && /model/i.test(body)) return `模型名不存在：${model}`;
  if (status === 404) return "接口路径错误";
  return `LLM 请求失败（HTTP ${status}）`;
}

