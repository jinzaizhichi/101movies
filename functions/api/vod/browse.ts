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

export async function handleVodBrowse(
  params: URLSearchParams,
  env: Record<string, any>,
): Promise<{ status: number; body: any }> {
  let sites: any[] = [];
  try {
    const raw = env?.VOD_SITES_JSON || process.env.VOD_SITES_JSON || "[]";
    sites = JSON.parse(raw);
  } catch {
    sites = [];
  }

  const requestedSite = (params.get("site") || "senlin").trim();
  const site =
    sites.find((s) => s && s.id === requestedSite) ||
    sites.find((s) => s && s.adult) ||
    sites[0];

  if (!site || !site.api) {
    return {
      status: 404,
      body: { error: `VOD site '${requestedSite}' not found` },
    };
  }

  const baseApi = String(site.api).replace(/\/+$/, "");
  const t = (params.get("t") || "").trim();
  const wd = (params.get("wd") || "").trim();
  const pg = Math.max(1, parseInt(params.get("pg") || "1", 10) || 1);
  const needClass = params.get("class") === "1";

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

    const classes = Array.isArray(classRes?.class)
      ? classRes.class
      : Array.isArray(listRes?.class)
        ? listRes.class
        : [];

    const availableSites = sites
      .filter((s) => s && s.id && s.api && !s.disabled)
      .map((s) => ({
        id: String(s.id),
        name: String(s.name || s.id),
        adult: Boolean(s.adult),
      }));

    return {
      status: 200,
      body: {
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
