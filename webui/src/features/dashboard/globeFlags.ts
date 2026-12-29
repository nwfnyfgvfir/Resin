import { getRegionFlag } from "../nodes/regions";

export type Pin = {
  code: string;
  label: string;
  x: number;
  y: number;
  z: number;
  size: number;
};

type Box = { left: number; top: number; width: number; height: number };
type Flag = Box & { pin: Pin; image: HTMLImageElement; pole: number };

export function loadFlags(codes: Set<string>, images: Map<string, HTMLImageElement>, redraw: () => void) {
  for (const code of codes) {
    if (images.has(code)) continue;
    const url = getRegionFlag(code);
    if (!url) continue;
    const image = new Image();
    image.addEventListener("load", redraw, { once: true });
    image.src = url;
    images.set(code, image);
  }
}

function contains(box: Box, x: number, y: number, padding: number) {
  return x >= box.left - padding && x <= box.left + box.width + padding
    && y >= box.top - padding && y <= box.top + box.height + padding;
}

function overlaps(a: Box, b: Box) {
  return a.left < b.left + b.width + 4 && b.left < a.left + a.width + 4
    && a.top < b.top + b.height + 4 && b.top < a.top + a.height + 4;
}

// Keep the foot of each pole on the projected region. Try both sides and
// stagger the heights for neighbours, leaving the dot if a cluster is full.
export function drawFlags(
  ctx: CanvasRenderingContext2D, pins: Pin[], images: Map<string, HTMLImageElement>,
  radius: number, canvasWidth: number, dark: boolean, focus?: string,
) {
  const flags: Flag[] = [];
  const selected = pins.find((pin) => focus ? pin.code === focus : pin.z > .18);
  const ordered = selected ? [selected, ...pins.filter((pin) => pin !== selected)] : pins;
  for (const pin of ordered) {
    const image = images.get(pin.code);
    if (!image?.complete || !image.naturalWidth || pin.z < .04) continue;
    const width = Math.max(18, radius * .16) * (.83 + .17 * pin.z);
    const height = width * 2 / 3;
    // Face away from a nearby pole instead of covering its base.
    const rightOccupied = pins.some((other) => other.x > pin.x && other.x < pin.x + width + 3
      && Math.abs(other.y - pin.y) < 16);
    const side = rightOccupied ? -1 : 1;
    for (const direction of [side, -side, 2 * side, -2 * side, 3 * side, -3 * side]) {
      const level = Math.abs(direction);
      const rise = level === 3 ? height / 2 : height + 10 + (level === 2 ? height + 5 : 0);
      const top = Math.max(4, pin.y - rise);
      const shift = level === 3 ? width + 5 : top + height > pin.y - 5 ? 9 : 0;
      const pole = pin.x + Math.sign(direction) * shift;
      const left = direction > 0 ? pole : pole - width;
      if (left < 3 || left + width > canvasWidth - 3) continue;
      const box = { left, top, width, height };
      if (flags.some((other) => overlaps(box, other))) continue;
      if (pin !== selected && pins.some((other) => other !== pin && contains(box, other.x, other.y, 5))) continue;
      flags.push({ ...box, pin, image, pole });
      break;
    }
  }

  ctx.save();
  ctx.lineCap = "round";
  for (const { pin, pole, top } of flags) {
    ctx.globalAlpha = Math.min(1, (pin.z - .04) * 7);
    ctx.beginPath();
    ctx.moveTo(pin.x, pin.y - pin.size);
    ctx.lineTo(pole, top - 1);
    ctx.strokeStyle = dark ? "#0b2543" : "#ffffff";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.strokeStyle = dark ? "#d2ecff" : "#355778";
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }
  for (const { pin, image, left, top, width, height } of flags) {
    ctx.save();
    ctx.globalAlpha = Math.min(1, (pin.z - .04) * 7);
    ctx.beginPath();
    ctx.roundRect(left, top, width, height, 1.5);
    ctx.shadowColor = "#001c4866";
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 1;
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.shadowColor = "transparent";
    ctx.clip();
    ctx.drawImage(image, left, top, width, height);
    ctx.restore();
  }
  ctx.restore();
  return flags;
}

export function flagAt(flags: Flag[], x: number, y: number) {
  return flags.find((flag) => contains(flag, x, y, 2))?.pin;
}

export function labelPosition(pin: Pin, flags: Flag[], width: number, height: number, labelWidth: number) {
  const half = labelWidth / 2;
  const center = Math.max(half + 6, Math.min(width - half - 6, pin.x));
  const above = (flags.find((flag) => flag.pin === pin)?.top ?? pin.y - 10) - 23;
  const below = pin.y + 32;
  const candidates = [
    [center, above], [center, below], [pin.x + half + 18, pin.y + 11],
    [pin.x - half - 18, pin.y + 11], [center, above - 22],
  ];
  for (const [x, y] of candidates) {
    const box = { left: x - half, top: y - 15, width: labelWidth, height: 30 };
    if (box.left < 4 || x + half > width - 4 || y < 19 || y > height - 19) continue;
    if (!flags.some((flag) => overlaps(box, flag) || contains(box, flag.pin.x, flag.pin.y, 6))) return { x, y };
  }
  return { x: center, y: above >= 19 ? above : below };
}
