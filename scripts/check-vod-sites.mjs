import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function loadSitesFromEnv() {
  let raw = (process.env.VOD_SITES_JSON || "").trim();
  if (!raw) {
    const envPath = path.join(repoRoot, ".env.local");
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, "utf8");
      const match = content.match(/^VOD_SITES_JSON=(.+)$/m);
      if (match) {
        raw = match[1].trim().replace(/^['"]|['"]$/g, "");
      }
    }
  }
  if (!raw) {
    console.error(
      "未找到 VOD_SITES_JSON。请先运行 npm run sync:env 或通过环境变量注入 VOD_SITES_JSON。",
    );
    process.exit(1);
  }
  return JSON.parse(raw);
}

function normalizeApiForDedup(apiUrl) {
  return String(apiUrl || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

async function probeSite(site, idx) {
  const api = String(site.api || "").trim();
  const baseApi = api.replace(/\/+$/, "");
  const sep = baseApi.includes("?") ? "&" : "?";
  const url = `${baseApi}${sep}ac=videolist&pg=1`;
  const start = Date.now();
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "okhttp/4.12.0",
        Accept: "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(8000),
    });
    const ms = Date.now() - start;
    if (!res.ok) {
      return {
        idx,
        id: site.id,
        name: site.name || site.id,
        tier: site.tier ?? 1,
        fastProbe: Boolean(site.fastProbe),
        api,
        ok: false,
        ms,
        items: 0,
        m3u8: 0,
        total: "-",
        err: `HTTP ${res.status}`,
      };
    }
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return {
        idx,
        id: site.id,
        name: site.name || site.id,
        tier: site.tier ?? 1,
        fastProbe: Boolean(site.fastProbe),
        api,
        ok: false,
        ms,
        items: 0,
        m3u8: 0,
        total: "-",
        err: "invalid JSON",
      };
    }
    const list = Array.isArray(data?.list) ? data.list : [];
    const m3u8 = list.filter((it) =>
      String(it?.vod_play_url || "").includes(".m3u8"),
    ).length;
    return {
      idx,
      id: site.id,
      name: site.name || site.id,
      tier: site.tier ?? 1,
      fastProbe: Boolean(site.fastProbe),
      api,
      ok: list.length > 0,
      ms,
      items: list.length,
      m3u8,
      total: data?.total ?? "-",
      err: list.length === 0 ? "empty list" : "",
    };
  } catch (err) {
    return {
      idx,
      id: site.id,
      name: site.name || site.id,
      tier: site.tier ?? 1,
      fastProbe: Boolean(site.fastProbe),
      api,
      ok: false,
      ms: Date.now() - start,
      items: 0,
      m3u8: 0,
      total: "-",
      err:
        err?.name === "TimeoutError"
          ? "timeout(>8s)"
          : String(err?.cause?.code || err?.message || err).slice(0, 40),
    };
  }
}

const sites = loadSitesFromEnv();
const results = await Promise.all(sites.map((s, i) => probeSite(s, i + 1)));

const dupMap = new Map();
for (const r of results) {
  const key = normalizeApiForDedup(r.api);
  if (!dupMap.has(key)) dupMap.set(key, []);
  dupMap.get(key).push(r.id);
}

console.log(
  "IDX | ID | NAME | TIER | FAST | STATUS | MS | M3U8/ITEMS | TOTAL | NOTE",
);
for (const r of results) {
  const key = normalizeApiForDedup(r.api);
  const group = dupMap.get(key) || [];
  const dupNote = group.length > 1 && group[0] !== r.id ? `dup:${group[0]}` : "";
  const note = [dupNote, r.err].filter(Boolean).join(" ");
  console.log(
    `${r.idx} | ${r.id} | ${r.name} | T${r.tier} | ${r.fastProbe ? "yes" : "-"} | ${r.ok ? "OK" : "FAIL"} | ${r.ms}ms | ${r.m3u8}/${r.items} | ${r.total} | ${note}`,
  );
}

const okCount = results.filter((r) => r.ok).length;
const failCount = results.length - okCount;
console.log(
  `\n汇总：共 ${results.length} 站，可用 ${okCount} 站，异常 ${failCount} 站。`,
);
