/** Place search via Nominatim (server-side so we can send a User-Agent as its policy requires). */

export async function GET(request: Request) {
  const q = new URL(request.url).searchParams.get("q")?.trim();
  if (!q || q.length > 200) return Response.json({ results: [] });
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", q);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("limit", "6");
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "terraprint/0.1", "Accept-Language": "en" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return Response.json({ results: [], error: `HTTP ${res.status}` }, { status: 502 });
    const data = (await res.json()) as {
      display_name: string;
      lat: string;
      lon: string;
      boundingbox: [string, string, string, string]; // south, north, west, east
    }[];
    return Response.json({
      results: data.map((d) => ({
        name: d.display_name,
        lon: Number(d.lon),
        lat: Number(d.lat),
        bbox: [Number(d.boundingbox[2]), Number(d.boundingbox[0]), Number(d.boundingbox[3]), Number(d.boundingbox[1])],
      })),
    });
  } catch (err) {
    return Response.json({ results: [], error: (err as Error).message }, { status: 502 });
  }
}
