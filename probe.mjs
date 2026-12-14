const query = process.argv.slice(2).join(" ") || "御坂美琴 炮姐";
const params = new URLSearchParams({ q: query, mkt: "zh-CN", setlang: "zh-Hans" });
const url = `https://cn.bing.com/search?${params.toString()}`;
const response = await fetch(url, {
  headers: {
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    accept: "text/html,application/xhtml+xml",
    "accept-language": "zh-CN,zh;q=0.9,en;q=0.7",
    "cache-control": "no-cache",
    pragma: "no-cache",
  },
  redirect: "follow",
});
const buffer = Buffer.from(await response.arrayBuffer());
const html = new TextDecoder("utf-8").decode(buffer);
const occurrenceCount = [...html.matchAll(/class="[^"]*\bb_algo\b/gi)].length;
const blocks =
  html.match(
    /<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>[\s\S]*?(?=<li[^>]*class="[^"]*\bb_algo\b|<\/ol>|<\/body>)/gi,
  ) ?? [];
const extracted = blocks.flatMap((block) => {
  const match = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
  return match?.[1] && match[2] ? [{ title: match[2].replace(/<[^>]*>/g, "").trim(), url: match[1] }] : [];
});

console.log(
  JSON.stringify(
    {
      query,
      url,
      status: response.status,
      contentType: response.headers.get("content-type"),
      contentEncoding: response.headers.get("content-encoding"),
      bytes: buffer.length,
      bAlgoOccurrences: occurrenceCount,
      extractedCount: extracted.length,
    },
    null,
    2,
  ),
);
