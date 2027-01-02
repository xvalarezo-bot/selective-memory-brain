// The logo and icons: the shapes are the owner's files, unchanged, and every icon is solid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { LOGO_BOX, LOGO_DOT, LOGO_PATHS, logoSvg } from "../../src/logo.js";
import { legalPage } from "../../src/legal.js";

const read = (f: string) => readFileSync(f, "utf8");
const shapes = (svg: string) => ({ paths: [...svg.matchAll(/ d="([^"]+)"/g)].map(m => m[1]), dot: /<circle[^>]*>/.exec(svg)![0].match(/[\d.]+(?=")|#\w+/g)!.map(x => x[0] === "#" ? x : Number(x)).sort().join(" ") });
const INDEX = read("web/index.html"), CSS = read("web/src/styles.css");

test("the logo and the browser icon hold exactly the shapes of the owner's files", () => {
  const logo = read("web/brand/smb-final-logo.svg"), icon = read("web/brand/smb-final-icon.svg");
  assert.deepEqual(LOGO_PATHS, shapes(logo).paths);
  assert.ok(logo.includes(`viewBox="${LOGO_BOX}"`));
  assert.equal([LOGO_DOT.cx, LOGO_DOT.cy, LOGO_DOT.r, LOGO_DOT.fill].sort().join(" "), shapes(logo).dot);
  assert.deepEqual(shapes(logoSvg()), shapes(logo));
  assert.deepEqual(shapes(read("web/public/favicon.svg")), shapes(icon));
});

test("the page and the legal pages name icons that exist, and the phone icons have no see-through part", () => {
  for (const html of [INDEX, legalPage("docs", "terms", "en")]) {
    const icons = [...html.matchAll(/<link rel="(?:icon|apple-touch-icon)" href="\/([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(icons, ["favicon.svg", "icon-192.png", "apple-touch-icon.png"]);
    for (const f of icons) assert.ok(existsSync(`web/public/${f}`), f);
  }
  for (const [f, size] of [["apple-touch-icon", 180], ["icon-192", 192], ["icon-512", 512]] as const) {
    const png = readFileSync(`web/public/${f}.png`);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size], f);
    assert.equal(png[25], 2, `${f}: plain color, no transparency`);
    assert.ok(!png.includes("tRNS"), f);
  }
});

test("the logo reads on every background it stands on, by day and by night", () => {
  const light = (hex: string) => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a: string, b: string) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const looks = [...CSS.matchAll(/--ground: (#\w{6}); --panel: (#\w{6});[^}]*?--logo: (#\w{6});/g)];
  assert.deepEqual(looks.map(l => l[3]), ["#170a4f", "#fff6e8", "#fff6e8"], "day, the device's night, and Dark picked");
  for (const [, ground, panel, logo] of looks) for (const on of [ground, panel]) assert.ok(ratio(logo, on) >= 7, `${logo} on ${on}`);
});
