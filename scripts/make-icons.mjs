import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";

const ROOT = process.cwd();
const OUT = path.join(ROOT, "public", "icons");
const APP = path.join(ROOT, "src", "app");

/**
 * 主屏图标源图（初音头像，2026-11-08 用户指定；2026-12-02 用户确认满版、不要黑边）。
 *
 * 版权约束（2026-12-02 用户强调）：这张插画**不能进公开仓库**。
 * - 原图 public/miku/*.jpg 早已被 .gitignore 排除；
 * - 生成出来的 PNG 图标同样含版权像素，所以 public/icons/*.png 也一律不进库，
 *   改为**构建时生成**。来源优先级：
 *   1) Vercel 构建：环境变量 ICON_IMAGE_B64（base64 或 data URL）；
 *   2) 本地开发：public/miku/miku-avatar.jpg（存在时，repo 里没有，但开发机上有）；
 *   3) 都没有（CI 等）：退回矢量 logo，保证构建永远不依赖版权素材。
 */
const PHOTO = path.join(ROOT, "public", "miku", "miku-avatar.jpg");

const NIGHT = "#1e1e2e";
const MIKU = "#39c5bb";
const BLUE = "#60a5fa";

/**
 * 矢量标记：用来生成 favicon（浏览器标签页 16px）和 icons/mark.svg。
 * 16px 下照片会糊成一团灰，剪影反而认得出来，所以 favicon 保留矢量。
 */
function mark({ scale = 1 } = {}) {
  return `<svg width="512" height="512" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${MIKU}"/>
      <stop offset="1" stop-color="${BLUE}"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" fill="${NIGHT}"/>
  <g transform="translate(256 256) scale(${scale}) translate(-256 -256)">
    <circle cx="256" cy="256" r="150" fill="url(#g)"/>
    <g transform="translate(256 256) scale(11.4) translate(-12 -12)" fill="#ffffff">
      <circle cx="12" cy="8.4" r="4.3"/>
      <path d="M8.3 7.6c-2.7.8-4.5 3-5 6-.4 2.5.1 4.8 1.1 6.8.3.6 1.1.5 1.3-.1.7-2.4 2-4.2 3.7-5.4l1.5-1-1.3-2.2c-.5-.9-1.1-1.6-1.8-1.9z"/>
      <path d="M15.7 7.6c2.7.8 4.5 3 5 6 .4 2.5-.1 4.8-1.1 6.8-.3.6-1.1.5-1.3-.1-.7-2.4-2-4.2-3.7-5.4l-1.5-1 1.3-2.2c.5-.9 1.1-1.6 1.8-1.9z"/>
      <circle cx="7.6" cy="9.9" r="1.3"/>
      <circle cx="16.4" cy="9.9" r="1.3"/>
    </g>
  </g>
</svg>`;
}

async function renderSvg(svg, size, file) {
  await sharp(Buffer.from(svg)).resize(size, size).png({ compressionLevel: 9 }).toFile(file);
  console.log(`  ✓ ${path.relative(ROOT, file)}  ${size}×${size}（矢量）`);
}

/**
 * 照片图标：默认满版铺满整个方形（inner = 1），不留任何底边。
 * 2026-12-02 用户明确不要黑边、接受系统圆角裁掉一点边缘；
 * inner < 1 时保留旧的安全区逻辑（目前只有 maskable 走 80%）。
 * position 用 top：源图头顶贴近上边缘，cover 裁掉的那 16px 从底部扣，保住头发。
 */
async function renderPhoto(size, file, source, inner = 1) {
  const n = Math.max(1, Math.round(size * inner));
  const photo = await sharp(source)
    .resize(n, n, { fit: "cover", position: "top" })
    .flatten({ background: NIGHT })
    .png()
    .toBuffer();

  if (n === size) {
    await writeFile(file, photo); // 满版：直接写，零底边
  } else {
    await sharp({ create: { width: size, height: size, channels: 3, background: NIGHT } })
      .composite([{ input: photo, gravity: "center" }])
      .png({ compressionLevel: 9, effort: 10 })
      .toFile(file);
  }
  console.log(`  ✓ ${path.relative(ROOT, file)}  ${size}×${size}（照片，${Math.round(inner * 100)}% 铺满）`);
}

/**
 * maskable 专用：Android 会把图标裁成圆形/水滴形，安全区只有中间直径约 80% 的圆。
 * 满版原图直接当 maskable 会被裁掉两侧手臂，所以缩到 80% 再垫一层深空底。
 */
async function renderMaskable(size, file, source) {
  const inner = Math.round(size * 0.8);
  const photo = await sharp(source)
    .resize(inner, inner, { fit: "cover", position: "centre" })
    .flatten({ background: NIGHT })
    .png()
    .toBuffer();

  await sharp({ create: { width: size, height: size, channels: 3, background: NIGHT } })
    .composite([{ input: photo, gravity: "center" }])
    .png({ compressionLevel: 9, effort: 10 })
    .toFile(file);
  console.log(`  ✓ ${path.relative(ROOT, file)}  ${size}×${size}（照片，缩到 80% 安全区）`);
}

/**
 * 源图优先级：环境变量 → 本地素材 → null（矢量兜底）。
 * 返回 Buffer（env）或路径字符串（本地文件）或 null。
 */
function loadSource() {
  const b64 = (process.env.ICON_IMAGE_B64 || "").trim();
  if (b64) {
    const data = b64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
    const buf = Buffer.from(data, "base64");
    if (buf.length > 0) {
      console.log(`来源：环境变量 ICON_IMAGE_B64（${buf.length} 字节）`);
      return buf;
    }
  }
  if (existsSync(PHOTO)) {
    console.log("来源：本地素材 public/miku/miku-avatar.jpg");
    return PHOTO;
  }
  console.log("没有可用的初音素材（ICON_IMAGE_B64 / 本地文件都没有）→ 用矢量 logo 兜底");
  return null;
}

async function main() {
  await mkdir(OUT, { recursive: true });

  const source = loadSource();

  if (source) {
    console.log("生成 PWA / 主屏图标（初音头像，满版）…");
    await renderPhoto(192, path.join(OUT, "icon-192.png"), source);
    await renderPhoto(512, path.join(OUT, "icon-512.png"), source);
    // maskable：Android 系统安装会裁成圆形，安全区是中间 80% 的圆，保留深底。
    await renderMaskable(512, path.join(OUT, "maskable-512.png"), source);
    // iOS 加到主屏时抓这个文件、自己裁圆角；满版即可，四角裁掉的是照片边角。
    await renderPhoto(180, path.join(OUT, "apple-touch-icon.png"), source);
  } else {
    console.log("生成 PWA / 主屏图标（矢量 logo 兜底，无版权素材）…");
    await renderSvg(mark(), 192, path.join(OUT, "icon-192.png"));
    await renderSvg(mark(), 512, path.join(OUT, "icon-512.png"));
    await renderSvg(mark(), 512, path.join(OUT, "maskable-512.png"));
    await renderSvg(mark(), 180, path.join(OUT, "apple-touch-icon.png"));
  }

  console.log("生成 favicon（矢量剪影，16px 下才认得出来）…");
  // App Router 会自动把 app/icon.png 当作 favicon（矢量，无版权问题）
  await renderSvg(mark(), 64, path.join(APP, "icon.png"));

  await writeFile(path.join(OUT, "mark.svg"), mark(), "utf8");
  console.log("  ✓ public/icons/mark.svg（矢量原件，备用）");
  console.log("完成。");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});