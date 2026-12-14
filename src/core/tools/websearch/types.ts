/** 单条联网检索结果。 */
export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

/** 可插拔的搜索提供方：索引层只依赖这个最小接口。 */
export interface SearchProvider {
  readonly name: string;
  search(query: string, limit: number, signal?: AbortSignal): Promise<SearchHit[]>;
}
