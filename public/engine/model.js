/* Shared trek model: days with distances along the route, used by the 3D map, the 2D fallback and the UI. */

export function buildModel(trek) {
  const D = trek.route.distance;
  const days = trek.days.map(day => {
    const out = { ...day };
    if (day.range) {
      out.first = day.range[0];
      out.last = day.range[1];
      out.startDist = D[out.first];
      out.endDist = D[out.last];
    }
    return out;
  });
  const distances = Float32Array.from(D);
  return {
    trek,
    days,
    route: { distances, elevation: trek.route.elevation, count: D.length, length: D[D.length - 1] || 0 },
  };
}

export async function fetchTrek(url) {
  const response = await fetch(new URL(url, location.href));
  if (!response.ok) throw new Error(`Could not load the trek (${response.status})`);
  return response.json();
}
