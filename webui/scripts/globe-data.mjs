// Run from webui: node scripts/globe-data.mjs path/to/ne_50m_admin_0_map_units.geojson
// Public domain map units: https://github.com/nvkelso/natural-earth-vector/tree/master/geojson
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const { features } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const labels = {};
const land = {};
const step = 1.5;
const populated = new Map();

// Sample the polygons with equally spaced parallels. Scale the number of
// points by latitude to maintain an even dot density across the sphere.
for (const { geometry, properties } of features) {
  const { ISO_A2_EH: code, LABEL_X: x, LABEL_Y: y, POP_EST: population } = properties;
  if (code !== "-99" && population > (populated.get(code) ?? -Infinity)) {
    populated.set(code, population);
    labels[code] = [Number(x.toFixed(2)), Number(y.toFixed(2))];
  }
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  const points = land[code] ??= [];
  for (const rings of polygons) {
    const latitudes = rings[0].map((p) => p[1]);
    const min = Math.min(...latitudes);
    const max = Math.max(...latitudes);
    for (let lat = Math.ceil(min / step) * step; lat <= max; lat += step) {
      const hits = [];
      for (const ring of rings) {
        for (let i = 1; i < ring.length; i++) {
          const [a, b] = ring[i - 1];
          const [c, d] = ring[i];
          if ((b > lat) !== (d > lat)) hits.push(a + (c - a) * (lat - b) / (d - b));
        }
      }
      hits.sort((a, b) => a - b);
      const stride = 360 / Math.max(1, Math.round(360 * Math.cos(lat * Math.PI / 180) / step));
      for (let i = 0; i < hits.length; i += 2) {
        for (let k = Math.ceil(hits[i] / stride); k * stride < hits[i + 1]; k++) {
          points.push(Number((k * stride).toFixed(2)), lat);
        }
      }
    }
  }
}

// Tiny territories missing at 1:50m. Represent the outlying islands by Wake.
// https://developers.google.com/public-data/docs/canonical/countries_csv
// https://www.marineregions.org/gazetteer.php?id=8597&p=details
labels.BV = [3.41, -54.42];
labels.GI = [-5.35, 36.14];
labels.UM = [166.64, 19.29];
const known = JSON.parse(readFileSync("node_modules/i18n-iso-countries/langs/en.json", "utf8")).countries;
for (const code of Object.keys(known)) {
  if (!labels[code]) throw new Error("Missing region " + code);
}
const output = new URL("../src/features/dashboard/earth.json", import.meta.url);
writeFileSync(output, JSON.stringify({ labels, land }) + "\n");
