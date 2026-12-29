import earth from "./earth.json";
import { drawFlags, flagAt, labelPosition, loadFlags, type Pin } from "./globeFlags";

const rad = Math.PI / 180;
const circle = 2 * Math.PI;
const labels: Record<string, number[]> = earth.labels;

function vertex(lon: number, lat: number) {
  const cos = Math.cos(lat * rad);
  return { x: cos * Math.sin(lon * rad), y: Math.sin(lat * rad), z: cos * Math.cos(lon * rad) };
}

type Point = ReturnType<typeof vertex>;
export type RegionMarker = {
  code: string;
  count: number;
  label: string;
};

const continents = Object.entries(earth.land).map(([code, coordinates]) => {
  const dots: Point[] = [];
  for (let i = 0; i < coordinates.length; i += 2) {
    dots.push(vertex(coordinates[i], coordinates[i + 1]));
  }
  return { code, dots };
});

// Use the same sphere and projection for coastlines, graticules and markers.
const grid: Point[][] = [];
for (let lon = 0; lon < 360; lon += 30) {
  grid.push(Array.from({ length: 61 }, (_, i) => vertex(lon, i * 3 - 90)));
}
for (let lat = -60; lat <= 60; lat += 30) {
  grid.push(Array.from({ length: 121 }, (_, i) => vertex(i * 3, lat)));
}

export function hasCoordinates(code: string) {
  return Object.hasOwn(labels, code);
}

function placeMarkers(regions: RegionMarker[]) {
  return regions.map((region) => {
    const [lon, lat] = labels[region.code];
    return { ...region, ...vertex(lon, lat), lon: lon * rad, lat: lat * rad };
  });
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function mountGlobe(canvas: HTMLCanvasElement, callout: HTMLDivElement) {
  const context = canvas.getContext("2d");
  if (!context) return;
  const ctx = context;
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let dark = false;
  let width = 0, height = 0, radius = 0;
  let calloutWidth = 0;
  let yaw = 90 * rad, tilt = 20 * rad;
  let markers: ReturnType<typeof placeMarkers> = [];
  const images = new Map<string, HTMLImageElement>();
  let highlighted = new Set<string>();
  let focus: string | undefined;
  let paused = false, visible = false;
  let frame = 0, previousTime = 0, elapsed = 0;
  let drag: { x: number; y: number; id: number } | undefined;
  let pointer: { x: number; y: number } | undefined;
  let hover: string | undefined;

  function draw(c: CanvasRenderingContext2D) {
    c.clearRect(0, 0, width, height);
    const cx = width / 2, cy = height / 2, r = radius;
    const cos = Math.cos(yaw), sin = Math.sin(yaw);
    const up = Math.cos(tilt), pitch = Math.sin(tilt);
    let x = 0, y = 0;
    function project(p: Point) {
      const depth = p.x * sin + p.z * cos;
      x = cx + r * (p.x * cos - p.z * sin);
      y = cy - r * (p.y * up - depth * pitch);
      return p.y * pitch + depth * up;
    }

    c.save();
    c.beginPath();
    c.arc(cx, cy, r, 0, circle);
    const ocean = c.createRadialGradient(cx - r * .33, cy - r * .45, 0, cx, cy, r);
    ocean.addColorStop(0, dark ? "#234d81" : "#ffffff");
    ocean.addColorStop(.72, dark ? "#122e56" : "#dfedff");
    ocean.addColorStop(.96, dark ? "#0b2043" : "#bed9fe");
    ocean.addColorStop(1, dark ? "#215891" : "#eafaff");
    c.fillStyle = ocean;
    c.shadowColor = dark ? "#2077f771" : "#4881d744";
    c.shadowBlur = r * .22;
    c.fill();
    c.shadowBlur = 0;
    c.clip();

    c.beginPath();
    for (const line of grid) {
      let connected = false;
      for (const p of line) {
        if (project(p) <= 0) {
          connected = false;
          continue;
        }
        if (connected) c.lineTo(x, y);
        else c.moveTo(x, y);
        connected = true;
      }
    }
    c.strokeStyle = dark ? "#70aefa32" : "#6499d632";
    c.lineWidth = .65;
    c.stroke();

    const land = c.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
    land.addColorStop(0, dark ? "#96d8ff" : "#71acf1");
    land.addColorStop(1, dark ? "#417ad2" : "#376ac3");
    for (const active of [false, true]) {
      c.beginPath();
      for (const area of continents) {
        if (highlighted.has(area.code) !== active) continue;
        for (const dot of area.dots) {
          const z = project(dot);
          if (z <= 0) continue;
          const size = r * (active ? .0103 : .0086) * Math.sqrt(.22 + .78 * z);
          c.moveTo(x + size, y);
          c.arc(x, y, size, 0, circle);
        }
      }
      c.fillStyle = active ? (dark ? "#42e1cf" : "#059eaa") : land;
      c.fill();
    }
    c.restore();
    c.beginPath();
    c.arc(cx, cy, r, 0, circle);
    c.strokeStyle = dark ? "#6fcfff99" : "#8dbbfaad";
    c.lineWidth = 1;
    c.stroke();

    const pins: Pin[] = [];
    for (const marker of markers) {
      const z = project(marker);
      if (z <= .015) continue;
      const size = 2.8 + 1.5 * Math.sqrt(marker.count / markers[0].count);
      pins.push({ code: marker.code, label: marker.label, x, y, z, size });
      c.globalAlpha = Math.min(1, z * 6);
      const glow = c.createRadialGradient(x, y, 0, x, y, size * 4.8);
      glow.addColorStop(0, dark ? "#28ffe9cf" : "#00bfa4a8");
      glow.addColorStop(1, "#00dcc300");
      c.fillStyle = glow;
      c.fillRect(x - size * 5, y - size * 5, size * 10, size * 10);
      c.beginPath();
      c.arc(x, y, size, 0, circle);
      c.fillStyle = dark ? "#19ffe2" : "#008a83";
      c.strokeStyle = "#ffffff";
      c.lineWidth = 1.45;
      c.fill();
      c.stroke();
    }
    c.globalAlpha = 1;
    const flags = drawFlags(c, pins, images, r, width, dark, focus);
    let featured: Pin | undefined;
    let best = -1;
    let nearest = 13;
    hover = undefined;
    for (const pin of pins) {
      if (pointer && !drag) {
        const distance = Math.hypot(pin.x - pointer.x, pin.y - pointer.y);
        if (distance < nearest) {
          nearest = distance;
          hover = pin.code;
        }
      }
      const priority = pin.z + .35 * (pin.size - 2.8);
      if (pin.z > .18 && priority > best && (!focus || pin.code === focus)) {
        best = priority;
        featured = pin;
      }
    }
    if (pointer && !drag && !focus) {
      const hovered = flagAt(flags, pointer.x, pointer.y) ?? pins.find((pin) => pin.code === hover);
      hover = hovered?.code;
      if (hovered) featured = hovered;
    }
    const hidden = !featured || !!drag;
    if (callout.hidden !== hidden) callout.hidden = hidden;
    if (featured && !drag) {
      const pulse = (elapsed / 2.4) % 1;
      c.beginPath();
      c.arc(featured.x, featured.y, 7 + 10 * pulse, 0, circle);
      c.strokeStyle = dark ? "#4effe6" : "#00887a";
      c.globalAlpha = .8 * (1 - pulse);
      c.stroke();
      c.globalAlpha = 1;
      if (callout.textContent !== featured.label || !calloutWidth) {
        callout.textContent = featured.label;
        calloutWidth = callout.offsetWidth;
      }
      const pos = labelPosition(featured, flags, width, height, calloutWidth);
      callout.style.transform = `translate(${pos.x}px,${pos.y}px) translate(-50%, -50%)`;
    }
  }

  function schedule() {
    if (!frame && visible && !document.hidden) frame = requestAnimationFrame(render);
  }
  function render(now: number) {
    frame = 0;
    if (!visible || document.hidden || !radius) return;
    const dt = Math.min((now - previousTime) / 1000, .06);
    const target = markers.find((marker) => marker.code === focus);
    let moving = false;
    if (target && !drag) {
      const delta = target.lon - yaw;
      const angle = Math.atan2(Math.sin(delta), Math.cos(delta));
      const amount = motion.matches ? 1 : 1 - Math.exp(-dt * 7);
      yaw += angle * amount;
      tilt += (target.lat - tilt) * amount;
      moving = Math.abs(angle) + Math.abs(target.lat - tilt) > .001;
    } else if (!paused && !drag && !hover) {
      if (dt < .03) {
        schedule();
        return;
      }
      elapsed += dt;
      yaw -= dt * .095;
      tilt += (rad * (14 + 19 * Math.sin(elapsed * .14)) - tilt) * dt;
    }
    previousTime = now;
    draw(ctx);
    if (moving || (!target && !paused && !drag && !hover)) schedule();
  }

  function resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    calloutWidth = 0;
    radius = Math.min(width * .385, height * .444);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    schedule();
  }
  function themeChanged() {
    const scheme = document.documentElement.style.colorScheme;
    dark = scheme === "dark" || (!scheme && systemDark.matches);
    schedule();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    schedule();
  });
  visibility.observe(canvas);
  const theme = new MutationObserver(themeChanged);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
  themeChanged();
  const controller = new AbortController();
  const options = { signal: controller.signal };
  systemDark.addEventListener("change", themeChanged, options);
  document.addEventListener("visibilitychange", schedule, options);
  canvas.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    drag = { x: event.clientX, y: event.clientY, id: event.pointerId };
    pointer = undefined;
    schedule();
  }, options);
  canvas.addEventListener("pointermove", (event) => {
    if (drag && event.pointerId === drag.id) {
      yaw -= (event.clientX - drag.x) / radius;
      tilt = clamp(tilt + (event.clientY - drag.y) / radius, -Math.PI / 2, Math.PI / 2);
      drag.x = event.clientX;
      drag.y = event.clientY;
    } else if (event.pointerType === "mouse") {
      pointer = { x: event.offsetX, y: event.offsetY };
    }
    schedule();
  }, options);
  canvas.addEventListener("pointerleave", () => {
    pointer = undefined;
    hover = undefined;
    schedule();
  }, options);
  canvas.addEventListener("lostpointercapture", () => {
    drag = undefined;
    schedule();
  }, options);

  return {
    update(regions: RegionMarker[], selected: string | undefined, stopped: boolean) {
      if (!markers.length && regions.length) {
        const [lon, lat] = labels[regions[0].code];
        yaw = lon * rad;
        tilt = clamp(lat, -25, 35) * rad;
      }
      markers = placeMarkers(regions);
      highlighted = new Set(regions.map((row) => row.code));
      loadFlags(highlighted, images, schedule);
      focus = selected;
      paused = stopped;
      schedule();
    },
    dispose() {
      visible = false;
      controller.abort();
      cancelAnimationFrame(frame);
      observer.disconnect();
      theme.disconnect();
      visibility.disconnect();
    },
  };
}
