#!/usr/bin/env node
// Scripts/make_icon.mjs —— 纯 Node(零依赖)生成 OpenProxyman 应用图标。
//
// 产出(可重复运行,幂等覆盖):
//   build/icon.ico — Vista+ ICO:ICONDIR(6B)+ ICONDIRENTRY(16B, width/height=0 表示 256)
//                    + 内嵌的 256x256 PNG 原始字节(仅此一档)
//   build/icon.png — 512x512 PNG(同一绘制函数按比例绘制)
//
// 画面:圆角方形背景(#2F65D0 → #1D4ED8 竖向渐变,逐像素插值),
//       居中白色 ↑↓ 双箭头(请求/响应,Proxyman 风格),矩形 + 三角逐像素判定,
//       圆角边缘做 1px 羽化(SDF 覆盖度)。
//
// 运行:node Scripts/make_icon.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');
const buildDir = path.join(rootDir, 'build');
fs.mkdirSync(buildDir, { recursive: true });

// ---------- CRC32(PNG chunk 校验,查表实现,多项式 0xEDB88320) ----------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// 自检:标准测试向量 "123456789" → 0xCBF43926
if (crc32(Buffer.from('123456789')) !== 0xcbf43926) throw new Error('CRC32 self-test failed');

// ---------- PNG 封装:手写 chunk(IHDR / IDAT / IEND) ----------
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePNG(width, height, rgba) {
  if (rgba.length !== width * height * 4) throw new Error('RGBA buffer size mismatch');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(6, 9); // color type: RGBA
  ihdr.writeUInt8(0, 10); // compression: deflate
  ihdr.writeUInt8(0, 11); // filter: 逐行 type 0(None)
  ihdr.writeUInt8(0, 12); // interlace: none
  // 每行前加 1 字节 filter type(0)
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw.fill(0, y * (stride + 1), y * (stride + 1) + 1);
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), // \x89PNG\r\n\x1a\n
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- 绘制 ----------
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// 圆角方形有向距离(像素坐标,d<0 在内部),用于边缘 1px 羽化
function roundedRectSDF(x, y, s, r) {
  const h = s / 2;
  const qx = Math.abs(x - h) - (h - r);
  const qy = Math.abs(y - h) - (h - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

// 单支箭头逐像素判定:三角头(按行半宽线性展开)+ 矩形杆;down=false 为向上箭头
function arrowAt(x, y, cx, yTip, yBot, headH, headW, shaftW, down) {
  const headTop = down ? yBot - headH : yTip;
  const headBot = down ? yBot : yTip + headH;
  if (y >= headTop && y < headBot) {
    const k = down ? (yBot - y) / headH : (y - yTip) / headH; // 0 在尖端 → 1 在底部
    if (Math.abs(x - cx) <= headW * k) return 1;
  }
  const shaftTop = down ? yTip : yTip + headH;
  const shaftBot = down ? yBot - headH : yBot;
  if (y >= shaftTop && y < shaftBot && Math.abs(x - cx) <= shaftW) return 1;
  return 0;
}

// 画一帧 size x size 的 RGBA(坐标全部按 size 归一,256/512 共用)
function render(S) {
  const rgba = Buffer.alloc(S * S * 4);
  const r = 0.2 * S; // 圆角半径
  const top = [0x2f, 0x65, 0xd0]; // #2F65D0
  const bot = [0x1d, 0x4e, 0xd8]; // #1D4ED8
  const yTip = 0.27 * S;
  const yBot = 0.73 * S;
  const headH = 0.15 * S;
  const headW = 0.13 * S;
  const shaftW = 0.05 * S;
  const xUp = 0.35 * S; // 左:↑
  const xDown = 0.65 * S; // 右:↓

  for (let y = 0; y < S; y++) {
    const py = y + 0.5;
    const t = py / S;
    const br = Math.round(top[0] + (bot[0] - top[0]) * t);
    const bg = Math.round(top[1] + (bot[1] - top[1]) * t);
    const bb = Math.round(top[2] + (bot[2] - top[2]) * t);
    for (let x = 0; x < S; x++) {
      const px = x + 0.5;
      const cover = clamp01(0.5 - roundedRectSDF(px, py, S, r)); // 边缘 1px 羽化
      const arrow =
        arrowAt(px, py, xUp, yTip, yBot, headH, headW, shaftW, false) |
        arrowAt(px, py, xDown, yTip, yBot, headH, headW, shaftW, true);
      const i = (y * S + x) * 4;
      rgba[i] = arrow ? 255 : br;
      rgba[i + 1] = arrow ? 255 : bg;
      rgba[i + 2] = arrow ? 255 : bb;
      rgba[i + 3] = Math.round(cover * 255);
    }
  }
  return rgba;
}

// ---------- ICO 封装:ICONDIR + 单条 ICONDIRENTRY(内嵌 PNG) ----------
function pngToIco(png) {
  const icondir = Buffer.alloc(6);
  icondir.writeUInt16LE(0, 0); // reserved
  icondir.writeUInt16LE(1, 2); // type: 1 = icon
  icondir.writeUInt16LE(1, 4); // image count
  const entry = Buffer.alloc(16);
  entry.writeUInt8(0, 0); // width:  0 = 256
  entry.writeUInt8(0, 1); // height: 0 = 256
  entry.writeUInt8(0, 2); // palette color count
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bit count
  entry.writeUInt32LE(png.length, 8); // bytes in resource
  entry.writeUInt32LE(6 + 16, 12); // image offset(紧跟目录)
  return Buffer.concat([icondir, entry, png]);
}

// ---------- 读回验证:PNG 签名 / IHDR / IDAT 解压尺寸;ICO 头字段 ----------
function verifyPNG(file, wantW, wantH, skipBytes = 0) {
  const buf = fs.readFileSync(file).subarray(skipBytes);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 8 || !sig.every((b, i) => buf[i] === b)) throw new Error(`${file}: PNG 签名不符`);
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (w !== wantW || h !== wantH) throw new Error(`${file}: IHDR ${w}x${h} != 期望 ${wantW}x${wantH}`);
  // 拼接全部 IDAT 并解压,核对原始扫描线总长
  const idats = [];
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    const crc = buf.readUInt32BE(off + 8 + len);
    if (crc !== crc32(buf.subarray(off + 4, off + 8 + len))) throw new Error(`${file}: ${type} CRC 不符`);
    if (type === 'IDAT') idats.push(data);
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idats));
  if (raw.length !== wantH * (wantW * 4 + 1)) throw new Error(`${file}: IDAT 解压尺寸不符`);
  return { bytes: buf.length, w, h };
}

function verifyICO(file) {
  const buf = fs.readFileSync(file);
  const reserved = buf.readUInt16LE(0);
  const type = buf.readUInt16LE(2);
  const count = buf.readUInt16LE(4);
  if (reserved !== 0 || type !== 1 || count !== 1) throw new Error(`${file}: ICONDIR 头不符`);
  const e = {
    width: buf.readUInt8(6),
    height: buf.readUInt8(7),
    colors: buf.readUInt8(8),
    reserved: buf.readUInt8(9),
    planes: buf.readUInt16LE(10),
    bitCount: buf.readUInt16LE(12),
    bytes: buf.readUInt32LE(14),
    offset: buf.readUInt32LE(18),
  };
  // 内嵌 PNG 签名核对
  const pngSigOk = e.offset + 8 <= buf.length && buf[e.offset] === 0x89 && buf[e.offset + 1] === 0x50;
  if (!pngSigOk || e.bytes !== buf.length - e.offset) throw new Error(`${file}: ICONDIRENTRY/PNG 载荷不符`);
  return { totalBytes: buf.length, reserved, type, count, ...e };
}

// ---------- 主流程 ----------
const png512 = encodePNG(512, 512, render(512));
const png256 = encodePNG(256, 256, render(256));
const ico = pngToIco(png256);

const iconPngPath = path.join(buildDir, 'icon.png');
const iconIcoPath = path.join(buildDir, 'icon.ico');
fs.writeFileSync(iconPngPath, png512);
fs.writeFileSync(iconIcoPath, ico);

const vp = verifyPNG(iconPngPath, 512, 512);
// ICO 前 22 字节是 ICONDIR(6B)+ ICONDIRENTRY(16B),跳过后按 PNG 规则核对内嵌图像
const v256 = verifyPNG(iconIcoPath, 256, 256, 22);
const ic = verifyICO(iconIcoPath);

console.log(`[make_icon] build/icon.png — PNG ${vp.w}x${vp.h} RGBA, ${vp.bytes} bytes(签名/IHDR/CRC/IDAT 解压 OK)`);
console.log(`[make_icon] build/icon.ico — ${ic.totalBytes} bytes, 内嵌 PNG ${v256.w}x${v256.h} ${v256.bytes} bytes(签名/IHDR/CRC/IDAT 解压 OK)`);
console.log(`[make_icon]   ICONDIR: reserved=${ic.reserved} type=${ic.type} count=${ic.count}`);
console.log(
  `[make_icon]   entry[0]: width=${ic.width}(0=256) height=${ic.height}(0=256) planes=${ic.planes} ` +
    `bitcount=${ic.bitCount} bytesInRes=${ic.bytes} offset=${ic.offset}`
);
console.log('[make_icon] done.');
