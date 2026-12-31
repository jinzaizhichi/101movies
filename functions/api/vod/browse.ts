export interface BrowseVodItem {
  vodId: string | number;
  typeId: string | number;
  typeName: string;
  vodName: string;
  vodPic: string;
  vodRemarks: string;
  vodTime: string;
  vodBlurb: string;
  source: {
    sourceId: string;
    sourceName: string;
    fromConfig: string;
    vodId: string | number;
    vodName: string;
    vodRemarks: string;
    vodPic: string;
    latencyMs: number;
    playGroups: Array<{
      id: string;
      label: string;
      episodes: Array<{ label: string; url: string; index: number }>;
    }>;
    episodes: Array<{ label: string; url: string; index: number }>;
  };
}

interface VodSiteConfig {
  id: string;
  name?: string;
  api: string;
  enabled?: boolean;
  disabled?: boolean;
  adult?: boolean;
  tier?: number;
}

interface VodApiResponse {
  list?: Array<Record<string, any>>;
  class?: unknown[];
  page?: number | string;
  pagecount?: number | string;
  total?: number | string;
}

function parseVodPlayData(rawFrom: string, rawUrl: string) {
  const froms = String(rawFrom || "default")
    .split("$$$")
    .map((s) => s.trim())
    .filter(Boolean);
  const urlGroups = String(rawUrl || "").split("$$$");
  const playGroups: Array<{
    id: string;
    label: string;
    episodes: Array<{ label: string; url: string; index: number }>;
  }> = [];

  urlGroups.forEach((groupStr, gIdx) => {
    const label = froms[gIdx] || `线路${gIdx + 1}`;
    const episodes: Array<{ label: string; url: string; index: number }> = [];
    groupStr
      .split("#")
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((entry, eIdx) => {
        const parts = entry.split("$");
        const epLabel = parts.length > 1 ? parts[0].trim() : `第${eIdx + 1}集`;
        const epUrl = (
          parts.length > 1 ? parts.slice(1).join("$") : parts[0]
        ).trim();
        if (epUrl.startsWith("http://") || epUrl.startsWith("https://")) {
          episodes.push({
            label: epLabel || "正片",
            url: epUrl,
            index: episodes.length,
          });
        }
      });
    if (episodes.length > 0) {
      playGroups.push({ id: `g_${gIdx}`, label, episodes });
    }
  });

  // 优先选择包含 m3u8 的线路作为默认播放列表
  playGroups.sort((a, b) => {
    const aM3u8 = a.episodes.some((e) => e.url.includes(".m3u8")) ? 1 : 0;
    const bM3u8 = b.episodes.some((e) => e.url.includes(".m3u8")) ? 1 : 0;
    return bM3u8 - aM3u8;
  });

  return {
    playGroups,
    episodes: playGroups[0]?.episodes || [],
  };
}

function buildBrowseItems(
  rawList: Array<Record<string, any>>,
  site: VodSiteConfig,
  latencyMs: number,
): BrowseVodItem[] {
  const items: BrowseVodItem[] = [];
  for (const row of rawList) {
    const { playGroups, episodes } = parseVodPlayData(
      row.vod_play_from,
      row.vod_play_url,
    );
    if (episodes.length === 0) continue;
    const vodName = String(row.vod_name || "").trim();
    const vodPic = String(row.vod_pic || "").trim();
    const vodRemarks = String(row.vod_remarks || row.type_name || "").trim();
    items.push({
      vodId: row.vod_id,
      typeId: row.type_id,
      typeName: String(row.type_name || ""),
      vodName,
      vodPic,
      vodRemarks,
      vodTime: String(row.vod_time || ""),
      vodBlurb: String(row.vod_blurb || vodName).trim(),
      source: {
        sourceId: site.id,
        sourceName: site.name || site.id,
        fromConfig: playGroups[0]?.label || "default",
        vodId: row.vod_id,
        vodName,
        vodRemarks,
        vodPic,
        latencyMs,
        playGroups,
        episodes,
      },
    });
  }
  return items;
}

function scoreKeywordRelevance(title: string, keyword: string): number {
  const t = title.toLowerCase();
  const q = keyword.toLowerCase();
  if (!q) return 0;
  if (t === q) return 3;
  if (t.startsWith(q)) return 2;
  if (t.includes(q)) return 1;
  return 0;
}

export async function handleVodBrowse(
  params: URLSearchParams,
  env: Record<string, any>,
): Promise<{ status: number; body: any }> {
  let rawSites: VodSiteConfig[] = [];
  try {
    const raw = env?.VOD_SITES_JSON || process.env.VOD_SITES_JSON || "[]";
    rawSites = JSON.parse(raw);
  } catch {
    rawSites = [];
  }

  const activeSites = rawSites.filter(
    (s): s is VodSiteConfig =>
      Boolean(s && s.id && s.api && s.enabled !== false && !s.disabled),
  );

  const availableSites = activeSites.map((s) => ({
    id: String(s.id),
    name: String(s.name || s.id),
    adult: Boolean(s.adult),
    tier: typeof s.tier === "number" ? s.tier : 1,
  }));

  if (activeSites.length === 0) {
    return {
      status: 404,
      body: { error: "No active VOD sites configured" },
    };
  }

  const requestedSite = (params.get("site") || "all").trim();
  const t = (params.get("t") || "").trim();
  const wd = (params.get("wd") || "").trim();
  const pg = Math.max(1, parseInt(params.get("pg") || "1", 10) || 1);
  const needClass = params.get("class") === "1";

  // 聚合模式：搜索时并发查询全部已启用站点（上限 18 站，严控 CF Workers 50 subrequest 预算）；
  // 浏览最新时仅并发查询速度最快的前 4 个主力站，兼顾响应速度与新鲜度。
  if (requestedSite === "all") {
    const tier3Sites = activeSites.filter((s) => (s.tier ?? 1) >= 3);
    const targetSites = wd
      ? activeSites.slice(0, 18)
      : (tier3Sites.length > 0 ? tier3Sites : activeSites).slice(0, 4);

    const perSiteTimeoutMs = wd ? 5500 : 5000;
    const perSiteLimit = wd ? 8 : 12;

    const settled = await Promise.allSettled(
      targetSites.map(async (site) => {
        const baseApi = String(site.api).replace(/\/+$/, "");
        const listUrl = new URL(baseApi);
        listUrl.searchParams.set("ac", "videolist");
        listUrl.searchParams.set("pg", String(wd ? 1 : pg));
        if (wd) listUrl.searchParams.set("wd", wd);

        const startMs = Date.now();
        const res = await fetch(listUrl.toString(), {
          headers: { "User-Agent": "okhttp/4.12.0" },
          signal: AbortSignal.timeout(perSiteTimeoutMs),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as VodApiResponse;
        const latencyMs = Date.now() - startMs;
        const rawList = Array.isArray(data?.list) ? data.list : [];
        const items = buildBrowseItems(rawList, site, latencyMs).slice(
          0,
          perSiteLimit,
        );
        return {
          site,
          tier: site.tier ?? 1,
          latencyMs,
          items,
        };
      }),
    );

    let succeededSites = 0;
    let hitSites = 0;
    const merged: Array<{ item: BrowseVodItem; tier: number }> = [];

    for (const r of settled) {
      if (r.status !== "fulfilled") continue;
      succeededSites += 1;
      if (r.value.items.length > 0) {
        hitSites += 1;
        for (const item of r.value.items) {
          merged.push({ item, tier: r.value.tier });
        }
      }
    }

    merged.sort((a, b) => {
      if (wd) {
        const relDiff =
          scoreKeywordRelevance(b.item.vodName, wd) -
          scoreKeywordRelevance(a.item.vodName, wd);
        if (relDiff !== 0) return relDiff;
        if (b.tier !== a.tier) return b.tier - a.tier;
        return a.item.source.latencyMs - b.item.source.latencyMs;
      }
      const timeDiff = b.item.vodTime.localeCompare(a.item.vodTime);
      if (timeDiff !== 0) return timeDiff;
      if (b.tier !== a.tier) return b.tier - a.tier;
      return a.item.source.latencyMs - b.item.source.latencyMs;
    });

    const items = merged.slice(0, 80).map((entry) => entry.item);

    return {
      status: 200,
      body: {
        mode: "aggregate",
        site: { id: "all", name: "全部站点（聚合）" },
        sites: availableSites,
        queriedSites: targetSites.length,
        succeededSites,
        hitSites,
        page: wd ? 1 : pg,
        pagecount: wd ? 1 : 20,
        total: items.length,
        classes: [],
        items,
      },
    };
  }

  const site =
    activeSites.find((s) => s.id === requestedSite) ||
    activeSites.find((s) => s.adult) ||
    activeSites[0];

  const baseApi = String(site.api).replace(/\/+$/, "");

  const listUrl = new URL(baseApi);
  listUrl.searchParams.set("ac", "videolist");
  listUrl.searchParams.set("pg", String(pg));
  if (t) listUrl.searchParams.set("t", t);
  if (wd) listUrl.searchParams.set("wd", wd);

  const classUrl = new URL(baseApi);
  classUrl.searchParams.set("ac", "list");

  const startMs = Date.now();
  try {
    const [listRes, classRes] = await Promise.all([
      fetch(listUrl.toString(), {
        headers: { "User-Agent": "okhttp/4.12.0" },
        signal: AbortSignal.timeout(8000),
      }).then((r) => r.json() as Promise<VodApiResponse>),
      needClass
        ? fetch(classUrl.toString(), {
            headers: { "User-Agent": "okhttp/4.12.0" },
            signal: AbortSignal.timeout(6000),
          })
            .then((r) => r.json() as Promise<VodApiResponse>)
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    const latencyMs = Date.now() - startMs;
    const rawList = Array.isArray(listRes?.list) ? listRes.list : [];
    const items = buildBrowseItems(rawList, site, latencyMs);

    const classes = Array.isArray(classRes?.class)
      ? classRes.class
      : Array.isArray(listRes?.class)
        ? listRes.class
        : [];

    return {
      status: 200,
      body: {
        mode: "single",
        site: { id: site.id, name: site.name || site.id },
        sites: availableSites,
        page: Number(listRes?.page || pg),
        pagecount: Number(listRes?.pagecount || 1),
        total: Number(listRes?.total || items.length),
        classes,
        items,
      },
    };
  } catch (err: any) {
    return {
      status: 502,
      body: { error: err?.message || "Upstream VOD browse failed" },
    };
  }
}

export const onRequestGet = async (context: {
  request: Request;
  env: Record<string, any>;
}) => {
  const url = new URL(context.request.url);
  const result = await handleVodBrowse(url.searchParams, context.env);
  return Response.json(result.body, {
    status: result.status,
    headers: {
      "Cache-Control":
        result.status === 200 ? "public, max-age=120" : "no-store",
    },
  });
};
