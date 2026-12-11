// One Image: The Fridge at 3 A.M.
// Pure Node 22 stdlib. Self-written PNG encoder + vector rasterizer.
// Deterministic: no random, no Date, no network. Output: $MAKEFUN_OUTPUT_DIR/entry.png when set, else <script-dir>/output/entry.png (1024x1024).
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

const W = 1024;
const H = 1024;

// ---------------------------------------------------------------- PNG encoder
const CRC_TABLE: number[] = (() => {
  const t: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t.push(c >>> 0);
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(rgba: Uint8Array, w: number, h: number): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ------------------------------------------------------------------ rasterizer
type RGB = [number, number, number];

const buf = new Uint8Array(W * H * 4);

function blendPx(x: number, y: number, c: RGB, a: number): void {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  const inv = 1 - a;
  buf[i] = Math.round(c[0] * a + buf[i] * inv);
  buf[i + 1] = Math.round(c[1] * a + buf[i + 1] * inv);
  buf[i + 2] = Math.round(c[2] * a + buf[i + 2] * inv);
  buf[i + 3] = 255;
}

function fillRect(x0: number, y0: number, x1: number, y1: number, c: RGB, a = 1): void {
  const xa = Math.max(0, Math.floor(x0));
  const xb = Math.min(W - 1, Math.ceil(x1));
  const ya = Math.max(0, Math.floor(y0));
  const yb = Math.min(H - 1, Math.ceil(y1));
  for (let y = ya; y <= yb; y++)
    for (let x = xa; x <= xb; x++) blendPx(x, y, c, a);
}

function fillCircle(cx: number, cy: number, r: number, c: RGB, a = 1): void {
  const xa = Math.max(0, Math.floor(cx - r));
  const xb = Math.min(W - 1, Math.ceil(cx + r));
  const ya = Math.max(0, Math.floor(cy - r));
  const yb = Math.min(H - 1, Math.ceil(cy + r));
  for (let y = ya; y <= yb; y++)
    for (let x = xa; x <= xb; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= r * r) blendPx(x, y, c, a);
    }
}

function fillEllipse(cx: number, cy: number, rx: number, ry: number, c: RGB, a = 1): void {
  const xa = Math.max(0, Math.floor(cx - rx));
  const xb = Math.min(W - 1, Math.ceil(cx + rx));
  const ya = Math.max(0, Math.floor(cy - ry));
  const yb = Math.min(H - 1, Math.ceil(cy + ry));
  for (let y = ya; y <= yb; y++)
    for (let x = xa; x <= xb; x++) {
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) blendPx(x, y, c, a);
    }
}

function fillPolygon(pts: [number, number][], c: RGB, a = 1): void {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [, y] of pts) {
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  for (let y = Math.max(0, Math.floor(minY)); y <= Math.min(H - 1, Math.ceil(maxY)); y++) {
    const xs: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const [x1, y1] = pts[i];
      const [x2, y2] = pts[(i + 1) % pts.length];
      if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) {
        xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
      }
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      for (let x = Math.max(0, Math.ceil(xs[k])); x <= Math.min(W - 1, Math.floor(xs[k + 1])); x++) {
        blendPx(x, y, c, a);
      }
    }
  }
}

function thickLine(x0: number, y0: number, x1: number, y1: number, w: number, c: RGB, a = 1): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy) || 1;
  const steps = Math.ceil(len);
  const r = w / 2;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    fillCircle(x0 + dx * t, y0 + dy * t, r, c, a);
  }
}

// Rounded rectangle via rect + corner circles.
function roundRect(x0: number, y0: number, x1: number, y1: number, r: number, c: RGB, a = 1): void {
  fillRect(x0 + r, y0, x1 - r, y1, c, a);
  fillRect(x0, y0 + r, x1, y1 - r, c, a);
  fillCircle(x0 + r, y0 + r, r, c, a);
  fillCircle(x1 - r, y0 + r, r, c, a);
  fillCircle(x0 + r, y1 - r, r, c, a);
  fillCircle(x1 - r, y1 - r, r, c, a);
}

// Vertical gradient band.
function vGrad(x0: number, y0: number, x1: number, y1: number, top: RGB, bot: RGB, a = 1): void {
  const steps = Math.max(1, Math.ceil(y1 - y0));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const c: RGB = [
      Math.round(top[0] + (bot[0] - top[0]) * t),
      Math.round(top[1] + (bot[1] - top[1]) * t),
      Math.round(top[2] + (bot[2] - top[2]) * t),
    ];
    fillRect(x0, y0 + i, x1, y0 + i + 1, c, a);
  }
}

// Soft radial glow.
function glow(cx: number, cy: number, r: number, c: RGB, peak: number): void {
  const xa = Math.max(0, Math.floor(cx - r));
  const xb = Math.min(W - 1, Math.ceil(cx + r));
  const ya = Math.max(0, Math.floor(cy - r));
  const yb = Math.min(H - 1, Math.ceil(cy + r));
  for (let y = ya; y <= yb; y++)
    for (let x = xa; x <= xb; x++) {
      const d = Math.hypot(x - cx, y - cy) / r;
      if (d < 1) blendPx(x, y, c, peak * (1 - d) * (1 - d));
    }
}

// ------------------------------------------------------------------- helpers
function eye(cx: number, cy: number, r: number, lookX = 0, lookY = 0): void {
  fillCircle(cx, cy, r, [255, 255, 255]);
  fillCircle(cx + lookX, cy + lookY, r * 0.5, [30, 30, 38]);
}

function mouthSmile(cx: number, cy: number, w: number): void {
  thickLine(cx - w / 2, cy, cx, cy + w * 0.28, 3, [40, 30, 30]);
  thickLine(cx, cy + w * 0.28, cx + w / 2, cy, 3, [40, 30, 30]);
}

// ------------------------------------------------------------------ the scene
function drawFridge(): void {
  // Night outside the fridge.
  vGrad(0, 0, W, H, [8, 12, 26], [16, 20, 40]);
  // Fridge outer door frame (dark steel).
  roundRect(58, 34, 966, 990, 26, [52, 58, 74]);
  roundRect(66, 42, 958, 982, 20, [34, 38, 52]);
  // Inner cavity, warm-lit at the top, darker toward the floor.
  vGrad(92, 66, 932, 958, [255, 226, 160], [214, 196, 168]);
  // Side walls get a cool shadow so the warm light reads.
  fillRect(92, 66, 132, 958, [120, 110, 96], 0.35);
  fillRect(892, 66, 932, 958, [120, 110, 96], 0.35);
  // Warm lamp glow from the top.
  glow(512, 92, 420, [255, 205, 110], 0.55);
  glow(512, 92, 180, [255, 235, 170], 0.7);
  // Lamp fixture.
  roundRect(452, 66, 572, 96, 10, [240, 220, 180]);
  fillEllipse(512, 96, 52, 12, [255, 246, 205]);
  fillEllipse(512, 94, 34, 7, [255, 255, 235]);
  // Floor of the fridge.
  fillRect(92, 906, 932, 958, [168, 148, 122], 0.6);
}

function drawClock(): void {
  // Small wall clock, top right, hands at 03:00.
  const cx = 836;
  const cy = 168;
  fillCircle(cx, cy, 58, [32, 34, 44]);
  fillCircle(cx, cy, 52, [252, 250, 240]);
  // Tick marks.
  for (let k = 0; k < 12; k++) {
    const ang = (k * Math.PI) / 6;
    const r1 = k % 3 === 0 ? 42 : 46;
    thickLine(
      cx + Math.sin(ang) * r1,
      cy - Math.cos(ang) * r1,
      cx + Math.sin(ang) * 49,
      cy - Math.cos(ang) * 49,
      k % 3 === 0 ? 4 : 2,
      [40, 40, 50],
    );
  }
  // Hour hand -> 3 o'clock (right). Minute hand -> 12 (up). 03:00.
  thickLine(cx, cy, cx + 26, cy, 6, [30, 30, 38]);
  thickLine(cx, cy, cx, cy - 36, 4, [30, 30, 38]);
  fillCircle(cx, cy, 5, [200, 60, 50]);
}

function drawShelves(): void {
  // Three glass shelves.
  for (const y of [306, 566, 806]) {
    fillRect(100, y, 924, y + 14, [226, 232, 236], 0.92);
    fillRect(100, y + 14, 924, y + 18, [160, 168, 176], 0.9);
  }
}

// One leftover container (rounded tub with lid + face).
function container(x: number, y: number, w: number, h: number, body: RGB, lid: RGB, lookX: number): void {
  roundRect(x, y, x + w, y + h, 14, body);
  roundRect(x - 4, y - 12, x + w + 4, y + 8, 8, lid);
  fillRect(x + 8, y + h * 0.32, x + w - 8, y + h * 0.36, [255, 255, 255], 0.25);
  const ey = y + h * 0.55;
  eye(x + w * 0.34, ey, 7, lookX, 0);
  eye(x + w * 0.66, ey, 7, lookX, 0);
  mouthSmile(x + w / 2, y + h * 0.78, 18);
}

function drawMeeting(): void {
  // --- Small whiteboard on an easel behind the table (presenter's board).
  thickLine(478, 300, 452, 392, 7, [120, 96, 70]);
  thickLine(588, 300, 614, 392, 7, [120, 96, 70]);
  roundRect(438, 218, 628, 306, 6, [96, 84, 66]);
  fillRect(446, 226, 620, 298, [253, 251, 240]);
  // Tiny chart on the board: bars + a pie slice (visual only, no words).
  fillRect(468, 272, 488, 290, [230, 90, 70]);
  fillRect(496, 258, 516, 290, [240, 170, 40]);
  fillRect(524, 244, 544, 290, [70, 160, 90]);
  fillCircle(584, 258, 20, [90, 130, 210]);
  fillPolygon([[584, 258], [584, 238], [604, 258]], [240, 170, 40]);
  fillCircle(584, 258, 5, [253, 251, 240]);

  // --- The little table.
  fillRect(392, 400, 676, 414, [150, 108, 62]);
  fillRect(398, 414, 414, 560, [120, 84, 46]);
  fillRect(654, 414, 670, 560, [120, 84, 46]);
  fillRect(392, 400, 676, 404, [178, 132, 80]);

  // --- Presenter: one container STANDING on the table, pointing at the board.
  container(478, 318, 84, 76, [232, 110, 60], [196, 70, 40], 2);
  // Raised arm pointing up-right at the board.
  thickLine(560, 348, 606, 306, 8, [232, 110, 60]);
  fillCircle(608, 304, 7, [232, 110, 60]);
  // Little pointer stick.
  thickLine(606, 306, 626, 288, 3, [60, 50, 40]);

  // --- Three listeners seated at the table, looking at the presenter.
  container(404, 452, 76, 68, [70, 150, 90], [46, 112, 66], 2);
  container(496, 458, 76, 68, [80, 120, 210], [56, 88, 170], 1);
  container(588, 452, 76, 68, [235, 180, 60], [200, 140, 30], -2);
  // A fourth listener seated at the left end of the table, looking right.
  container(306, 470, 70, 62, [190, 90, 160], [150, 60, 125], 3);
}

function drawMilkGuard(): void {
  // --- Milk carton standing guard at the front of the middle shelf (right).
  const x = 742;
  const y = 330; // top of cap
  const w = 118;
  const h = 232; // down to the shelf (562)
  // Soft shadow under the guard.
  fillEllipse(x + w / 2, 566, 74, 12, [60, 45, 30], 0.35);
  // Carton body: white with a blue top fold.
  roundRect(x, y + 34, x + w, y + h, 10, [248, 248, 244]);
  fillPolygon([[x, y + 34], [x + w, y + 34], [x + w - 14, y], [x + 14, y]], [214, 226, 238]);
  fillRect(x, y + 30, x + w, y + 38, [70, 120, 200]);
  // Blue label band.
  fillRect(x, y + 118, x + w, y + 168, [64, 116, 196]);
  fillCircle(x + w / 2, y + 143, 16, [255, 255, 255]);
  fillCircle(x + w / 2, y + 143, 9, [64, 116, 196]);
  // Stern guard face: flat brows, watchful eyes.
  const ey = y + 82;
  eye(x + 34, ey, 10, 3, 0);
  eye(x + w - 34, ey, 10, 3, 0);
  thickLine(x + 22, ey - 18, x + 48, ey - 14, 5, [30, 30, 38]);
  thickLine(x + w - 22, ey - 18, x + w - 48, ey - 14, 5, [30, 30, 38]);
  thickLine(x + w / 2 - 14, ey + 26, x + w / 2 + 14, ey + 26, 4, [40, 40, 46]);
  // Crossed arms (guard stance).
  thickLine(x + 6, y + 190, x + w - 6, y + 214, 12, [232, 232, 228]);
  thickLine(x + w - 6, y + 190, x + 6, y + 214, 12, [222, 222, 218]);
  // Little gold badge.
  fillCircle(x + w - 22, y + 196, 9, [240, 190, 60]);
  fillCircle(x + w - 22, y + 196, 4, [180, 130, 30]);
}

function drawCake(): void {
  // --- Cake slice hiding shyly in the left corner of the middle shelf,
  //     peeking from behind a tall jar, with ONE clear bite taken out.
  // Tall jar it hides behind.
  roundRect(196, 372, 268, 562, 12, [140, 170, 120]);
  roundRect(200, 360, 264, 376, 6, [110, 130, 95]);
  fillEllipse(232, 420, 22, 30, [120, 148, 104], 0.5);
  // Cake slice (wedge), mostly hidden behind the jar.
  const cx = 128;
  const cy = 470;
  fillPolygon(
    [[cx, cy - 52], [cx + 118, cy + 40], [cx, cy + 92]],
    [244, 214, 178],
  );
  // Pink frosting on the slanted top edge.
  thickLine(cx + 4, cy - 46, cx + 112, cy + 34, 14, [238, 130, 165]);
  // Cream layer.
  thickLine(cx + 6, cy - 6, cx + 96, cy + 52, 8, [255, 244, 220]);
  // Cherry on the visible tip.
  fillCircle(cx + 8, cy - 52, 11, [205, 45, 70]);
  // THE BITE: a clear round notch bitten out of the top edge.
  fillCircle(cx + 62, cy - 8, 17, [255, 226, 160]); // fridge-wall color = the missing bite
  // Shy eyes peeking over the frosting.
  eye(cx + 44, cy - 26, 6, 2, 0);
  eye(cx + 72, cy - 12, 6, 2, 0);
  // Blush of embarrassment.
  fillCircle(cx + 34, cy - 8, 6, [240, 130, 130], 0.7);
}

function drawPickles(): void {
  // --- Pickles playing poker on the bottom shelf, around a small round table.
  const ty = 700;
  // Round table.
  fillEllipse(512, ty + 6, 128, 26, [150, 108, 62]);
  fillRect(498, ty + 6, 526, 800, [120, 84, 46]);
  fillEllipse(512, ty + 2, 128, 24, [178, 132, 80]);
  // Cards on the table (white rectangles, red pips).
  const cards: [number, number, number][] = [
    [452, 690, -14],
    [500, 682, 4],
    [548, 690, 12],
    [476, 706, 8],
    [530, 706, -8],
  ];
  for (const [x, y, rot] of cards) {
    const c = Math.cos((rot * Math.PI) / 180);
    const s = Math.sin((rot * Math.PI) / 180);
    const hw = 15;
    const hh = 21;
    const pts: [number, number][] = [
      [-hw, -hh],
      [hw, -hh],
      [hw, hh],
      [-hw, hh],
    ].map(([px, py]) => [x + px * c - py * s, y + px * s + py * c] as [number, number]);
    fillPolygon(pts, [252, 250, 244]);
    fillCircle(x, y, 4, [205, 45, 70]);
  }
  // Chip stack.
  fillEllipse(596, 696, 16, 5, [205, 45, 70]);
  fillEllipse(596, 690, 16, 5, [240, 170, 40]);
  fillEllipse(596, 684, 16, 5, [70, 160, 90]);

  // Three pickle players (green capsules with faces + bumps).
  const players: [number, number, number][] = [
    [352, 640, 1],
    [512, 606, 0],
    [672, 640, -1],
  ];
  for (const [px, py, look] of players) {
    fillEllipse(px, py + 62, 34, 10, [60, 45, 30], 0.3);
    roundRect(px - 26, py, px + 26, py + 108, 26, [96, 168, 62]);
    fillCircle(px - 26, py + 22, 7, [110, 185, 72]);
    fillCircle(px + 26, py + 52, 7, [110, 185, 72]);
    fillCircle(px - 26, py + 82, 7, [110, 185, 72]);
    eye(px - 11, py + 34, 6, look * 2, 0);
    eye(px + 11, py + 34, 6, look * 2, 0);
    mouthSmile(px, py + 56, 14);
  }
  // One pickle holds cards up, hiding its face (the bluffer).
  fillPolygon([[486, 660], [538, 660], [532, 700], [492, 700]], [252, 250, 244]);
  fillCircle(500, 678, 4, [205, 45, 70]);
  fillCircle(524, 678, 4, [40, 40, 46]);
}

function drawBottomShelf(): void {
  // Quiet jars and bottles on the lowest shelf, out of the action.
  roundRect(150, 830, 220, 906, 12, [120, 140, 150]);
  roundRect(240, 846, 300, 906, 10, [150, 120, 90]);
  fillEllipse(760, 872, 34, 34, [130, 110, 80]);
  fillRect(748, 830, 772, 872, [130, 110, 80]);
  fillRect(812, 844, 856, 906, [110, 130, 120]);
  // Sleepy jam jar with closed eyes.
  roundRect(560, 842, 640, 906, 10, [190, 90, 90]);
  thickLine(576, 866, 592, 866, 3, [60, 30, 30]);
  thickLine(608, 866, 624, 866, 3, [60, 30, 30]);
}

function drawScene(): void {
  drawFridge();
  drawClock();
  drawShelves();
  drawMeeting();
  drawMilkGuard();
  drawCake();
  drawPickles();
  drawBottomShelf();
  // Warm vignette: darker corners so the lamp-lit middle pops.
  glow(0, 0, 300, [8, 12, 26], 0.35);
  glow(1024, 0, 300, [8, 12, 26], 0.35);
  glow(0, 1024, 320, [8, 12, 26], 0.4);
  glow(1024, 1024, 320, [8, 12, 26], 0.4);
}

// ---------------------------------------------------------------------- main
function main(): void {
  drawScene();
  const png = encodePng(buf, W, H);
  const scriptDir = path.dirname(new URL(import.meta.url).pathname);
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ? process.env.MAKEFUN_OUTPUT_DIR : path.join(scriptDir, "output");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "entry.png"), png);
}

main();
