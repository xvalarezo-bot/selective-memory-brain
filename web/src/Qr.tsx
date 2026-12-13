import qrcode from "qrcode-generator";

/** A QR code drawn as one SVG path, dark on light whatever the theme, so any
 *  phone camera reads it. The text is only encoded, never shown. */
export function Qr({ text, label, size = 240 }: { text: string; label: string; size?: number }) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 4;
  let d = "";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
  const full = n + quiet * 2;
  return (
    <svg className="qr" role="img" aria-label={label} viewBox={`0 0 ${full} ${full}`} width={size} height={size} shapeRendering="crispEdges" data-testid="qr">
      <rect width={full} height={full} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
