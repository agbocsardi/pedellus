#!/usr/bin/env node
// Render the top-left (idle) cell of the shared sheet on an opaque dusk field.
// The OS supplies its own mask. Run npm run icons to refresh both clients.
import { Resvg } from "@resvg/resvg-js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const outDir = resolve(dirname(fileURLToPath(import.meta.url)), "../public/icons");

const sheet = readFileSync(new URL("../src/Carpathians.xcassets/Observer.imageset/Observer.svg", import.meta.url), "utf8");
const icon = sheet.replace('width="720" height="240" viewBox="0 0 720 240"',
  'width="120" height="120" viewBox="0 0 120 120"');

function render(size) {
  const image = new Resvg(icon, {
    background: "#1d2924", fitTo: { mode: "width", value: size }, font: { loadSystemFonts: false },
  }).render();
  if (image.width !== size || image.height !== size) throw new Error("Unexpected sprite sheet layout");
  return png(size, size, image.pixels);
}

mkdirSync(outDir, { recursive: true });
function writeIcons() {
  for (const size of [192, 512]) writeFileSync(resolve(outDir, "icon-" + size + ".png"), render(size));
  writeFileSync(resolve(outDir, "apple-touch-icon-180.png"), render(180));
  writeFileSync(resolve(outDir, "../../../../ios/App/Assets.xcassets/AppIcon.appiconset/AppIcon.png"), render(1024));
}

// -- minimal PNG writer ----------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const t = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

function png(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB. iOS app icons must have no alpha channel.
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    let dst = y * (width * 3 + 1) + 1;
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4;
      raw[dst++] = rgba[src];
      raw[dst++] = rgba[src + 1];
      raw[dst++] = rgba[src + 2];
    }
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

writeIcons();
