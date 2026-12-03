"use client";
import { useEffect, useMemo, useState } from "react";
import { getSensors, getHistory, errText, type Sensor } from "@/lib/api";

/* ---------- Konfigurasi ---------- */
const PREVIEW_LIMIT = 100;
// Pembacaan dari sensor berbeda dianggap satu baris jika waktu rekamnya jatuh pada detik yang sama.
const BUCKET_MS = 1000;

const wibDate = (offsetDays = 0) =>
  new Date(Date.now() - offsetDays * 864e5).toLocaleDateString("sv-SE", {
    timeZone: "Asia/Jakarta",
  });

// WIB = UTC+7 tanpa DST, format "YYYY-MM-DD HH:mm:ss"
const fmtTs = (ms: number) =>
  new Date(ms + 7 * 36e5).toISOString().slice(0, 19).replace("T", " ");

/* ---------- Tipe data tabel (format lebar) ---------- */
interface Col {
  name: string;
  unit: string;
}
interface Row {
  t: number;
  v: (number | null)[];
}
interface Table {
  cols: Col[];
  rows: Row[];
}

const headerOf = (c: Col) => (c.unit ? `${c.name} (${c.unit})` : c.name);
const HEAD_TIME = "Waktu (WIB)";

/* ---------- Pivot: 1 baris = 1 waktu rekam, 1 kolom = 1 sensor ---------- */
async function loadTable(names: string[], start: string, end: string): Promise<Table> {
  const results = await Promise.all(names.map((n) => getHistory(n, start, end)));
  const map = new Map<number, (number | null)[]>();

  results.forEach((r, ci) => {
    for (const d of r.data) {
      const t = Math.floor(new Date(d.recordedAt).getTime() / BUCKET_MS) * BUCKET_MS;
      let row = map.get(t);
      if (!row) {
        row = new Array<number | null>(names.length).fill(null);
        map.set(t, row);
      }
      row[ci] = d.value;
    }
  });

  return {
    cols: results.map((r, i) => ({ name: names[i], unit: r.sensor.unit })),
    rows: [...map.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v })),
  };
}

/* ---------- CSV ---------- */
const esc = (v: string | number | null) =>
  typeof v === "number" ? String(v) : `"${String(v ?? "").replace(/"/g, '""')}"`;

function buildCsv(tb: Table): Blob {
  const lines = [
    [HEAD_TIME, ...tb.cols.map(headerOf)].map(esc).join(","),
    ...tb.rows.map((r) => [fmtTs(r.t), ...r.v].map(esc).join(",")),
  ];
  return new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
}

/* ---------- XLSX (tanpa pustaka tambahan) ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ZIP tanpa kompresi (method 0), cukup untuk paket .xlsx
function zip(files: { path: string; data: string }[]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const name = enc.encode(f.path);
    const data = enc.encode(f.data);
    const crc = crc32(data);

    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true);
    lh.setUint16(12, 0x21, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, data.length, true);
    lh.setUint32(22, data.length, true);
    lh.setUint16(26, name.length, true);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(14, 0x21, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, data.length, true);
    ch.setUint32(24, data.length, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);

    parts.push(new Uint8Array(lh.buffer), name, data);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + data.length;
  }

  const cdSize = central.reduce((s, b) => s + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);

  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((s, b) => s + b.length, 0));
  let p = 0;
  for (const b of all) {
    out.set(b, p);
    p += b.length;
  }
  return out;
}

const xml = (s: string) =>
  s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);

function colLetter(i: number) {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function buildXlsx(tb: Table): Blob {
  const heads = [HEAD_TIME, ...tb.cols.map(headerOf)];
  const str = (ref: string, v: string, s = 0) =>
    `<c r="${ref}" t="inlineStr"${s ? ` s="${s}"` : ""}><is><t>${xml(v)}</t></is></c>`;

  const sheetRows = [
    `<row r="1">${heads.map((h, i) => str(`${colLetter(i)}1`, h, 1)).join("")}</row>`,
    ...tb.rows.map((r, k) => {
      const n = k + 2;
      const cells = [
        str(`A${n}`, fmtTs(r.t)),
        ...r.v.map((v, i) => (v === null ? "" : `<c r="${colLetter(i + 1)}${n}"><v>${v}</v></c>`)),
      ];
      return `<row r="${n}">${cells.join("")}</row>`;
    }),
  ];

  const lastCol = colLetter(heads.length - 1);
  const sheet =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols><col min="1" max="1" width="22" customWidth="1"/><col min="2" max="${heads.length}" width="20" customWidth="1"/></cols>` +
    `<sheetData>${sheetRows.join("")}</sheetData>` +
    `<autoFilter ref="A1:${lastCol}${tb.rows.length + 1}"/>` +
    `</worksheet>`;

  const H = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
  const bytes = zip([
    {
      path: "[Content_Types].xml",
      data:
        H +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `</Types>`,
    },
    {
      path: "_rels/.rels",
      data:
        H +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
    },
    {
      path: "xl/workbook.xml",
      data:
        H +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets><sheet name="Data Sensor" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      path: "xl/_rels/workbook.xml.rels",
      data:
        H +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `</Relationships>`,
    },
    {
      path: "xl/styles.xml",
      data:
        H +
        `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
        `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
        `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
        `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
        `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
        `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>` +
        `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
        `</styleSheet>`,
    },
    { path: "xl/worksheets/sheet1.xml", data: sheet },
  ]);

  return new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

function saveBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- Gaya khusus panel ini (grafik dan scrollbar tabel) ---------- */
const CSS = `
#unduh .xc{margin:16px 0 20px;border:1px solid var(--line);border-radius:12px;background:var(--panel-2);padding:12px 12px 8px}
#unduh .xc-chips{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px}
#unduh .xc-chip{display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;border:1px solid var(--line-strong);background:transparent;color:var(--text);font:inherit;font-size:.82rem;font-weight:600;cursor:pointer;transition:opacity .2s,border-color .2s}
#unduh .xc-chip span{width:10px;height:10px;border-radius:50%}
#unduh .xc-chip.off{opacity:.45}
#unduh .xc-chip:hover{border-color:var(--yellow)}
#unduh .xc svg{display:block;width:100%;height:auto;touch-action:pan-y}
#unduh .xc-line{transition:opacity .2s}

#unduh .tablebox{scroll-behavior:smooth;overscroll-behavior:contain}
#unduh .tablebox::-webkit-scrollbar{width:12px;height:12px}
#unduh .tablebox::-webkit-scrollbar-track{background:transparent}
#unduh .tablebox::-webkit-scrollbar-thumb{background-color:var(--line-strong);background-clip:content-box;border:3px solid transparent;border-radius:999px;transition:background-color .25s}
#unduh .tablebox:hover::-webkit-scrollbar-thumb{background-color:var(--yellow)}
#unduh .tablebox::-webkit-scrollbar-thumb:hover{background-color:var(--yellow-hover)}
#unduh .tablebox::-webkit-scrollbar-corner{background:transparent}
@supports (-moz-appearance:none){
  #unduh .tablebox{scrollbar-width:thin;scrollbar-color:var(--line-strong) transparent}
  #unduh .tablebox:hover{scrollbar-color:var(--yellow) transparent}
}
`;

/* ---------- Grafik keseluruhan ---------- */
const COLORS = ["#FFC400", "#38bdf8", "#34d399", "#f87171", "#a78bfa", "#fb923c", "#f472b6", "#a3e635"];
const MAX_PTS = 600;
const CW = 860;
const CH = 300;
const PL = 52;
const PR = 20;
const PT = 16;
const PB = 34;

function SensorChart({ table }: { table: Table }) {
  const { cols, rows } = table;
  const [hidden, setHidden] = useState<string[]>([]);
  const [hover, setHover] = useState<number | null>(null);

  // Titik digambar maksimal MAX_PTS agar tetap ringan
  const pts = useMemo(() => {
    const k = Math.ceil(rows.length / MAX_PTS);
    return k <= 1 ? rows : rows.filter((_, i) => i % k === 0 || i === rows.length - 1);
  }, [rows]);

  const stat = useMemo(
    () =>
      cols.map((_, ci) => {
        let min = Infinity;
        let max = -Infinity;
        for (const r of rows) {
          const v = r.v[ci];
          if (v === null) continue;
          if (v < min) min = v;
          if (v > max) max = v;
        }
        return min === Infinity ? { min: 0, max: 0 } : { min, max };
      }),
    [cols, rows]
  );

  const active = cols.map((_, i) => i).filter((i) => !hidden.includes(cols[i].name));
  const single = active.length === 1;

  const t0 = rows[0].t;
  const t1 = rows[rows.length - 1].t;
  const tSpan = t1 - t0 || 1;
  const plotW = CW - PL - PR;
  const plotH = CH - PT - PB;

  let lo = 0;
  let hi = 1;
  if (single) {
    const s = stat[active[0]];
    const pad = (s.max - s.min) * 0.1 || 1;
    lo = s.min - pad;
    hi = s.max + pad;
  }

  const x = (t: number) => PL + ((t - t0) / tSpan) * plotW;
  const y = (ci: number, v: number) => {
    const s = stat[ci];
    const n = single ? (v - lo) / (hi - lo) : s.max === s.min ? 0.5 : (v - s.min) / (s.max - s.min);
    return PT + plotH * (1 - n);
  };

  const digits = hi - lo < 10 ? 2 : hi - lo < 100 ? 1 : 0;
  const multiDay = fmtTs(t0).slice(0, 10) !== fmtTs(t1).slice(0, 10);

  const pathOf = (ci: number) => {
    let d = "";
    for (const r of pts) {
      const v = r.v[ci];
      if (v === null) continue;
      d += `${d ? "L" : "M"}${x(r.t).toFixed(1)},${y(ci, v).toFixed(1)}`;
    }
    return d;
  };

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const b = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - b.left) / b.width) * CW;
    const t = t0 + ((px - PL) / plotW) * tSpan;
    let a = 0;
    let z = pts.length - 1;
    while (z - a > 1) {
      const m = (a + z) >> 1;
      if (pts[m].t < t) a = m;
      else z = m;
    }
    setHover(Math.abs(pts[a].t - t) <= Math.abs(pts[z].t - t) ? a : z);
  }

  const hp = hover !== null ? pts[hover] : null;
  const boxW = 190;
  const boxH = 26 + active.length * 16;
  const hx = hp ? x(hp.t) : 0;
  const bx = hx + 12 + boxW > CW - 4 ? hx - 12 - boxW : hx + 12;

  return (
    <div className="xc">
      <div className="xc-chips" role="group" aria-label="Pilih parameter grafik">
        {cols.map((c, i) => {
          const off = hidden.includes(c.name);
          return (
            <button
              key={c.name}
              type="button"
              aria-pressed={!off}
              className={`xc-chip${off ? " off" : ""}`}
              onClick={() => setHidden((h) => (off ? h.filter((n) => n !== c.name) : [...h, c.name]))}
            >
              <span style={{ background: COLORS[i % COLORS.length] }} />
              {c.name}
            </button>
          );
        })}
      </div>

      {active.length === 0 ? (
        <p className="msg">Pilih minimal satu parameter untuk menampilkan grafik.</p>
      ) : (
        <>
          {!single && (
            <p className="meta" style={{ margin: "0 0 6px" }}>
              Sumbu Y dinormalisasi 0 hingga 100% terhadap rentang tiap parameter. Arahkan kursor untuk melihat nilai asli.
            </p>
          )}
          <svg
            viewBox={`0 0 ${CW} ${CH}`}
            role="img"
            aria-label="Grafik data sensor"
            onPointerMove={onMove}
            onPointerDown={onMove}
            onPointerLeave={() => setHover(null)}
          >
            {[0, 0.25, 0.5, 0.75, 1].map((p) => {
              const yy = PT + plotH * p;
              return (
                <g key={p}>
                  <line x1={PL} x2={CW - PR} y1={yy} y2={yy} stroke="var(--line)" strokeDasharray="3 3" />
                  <text x={PL - 8} y={yy + 4} fill="var(--axis-text, #fff)" fontSize="11" fontWeight="600" textAnchor="end">
                    {single ? (hi - p * (hi - lo)).toFixed(digits) : `${Math.round((1 - p) * 100)}%`}
                  </text>
                </g>
              );
            })}

            {[0, 1, 2, 3, 4].map((i) => {
              const t = t0 + (tSpan * i) / 4;
              const label = multiDay ? fmtTs(t).slice(5, 16) : fmtTs(t).slice(11, 19);
              return (
                <text
                  key={i}
                  x={x(t)}
                  y={CH - 10}
                  fill="var(--axis-text, #fff)"
                  fontSize="11"
                  fontWeight="600"
                  textAnchor={i === 0 ? "start" : i === 4 ? "end" : "middle"}
                >
                  {label}
                </text>
              );
            })}

            {active.map((ci) => (
              <path
                key={cols[ci].name}
                className="xc-line"
                d={pathOf(ci)}
                fill="none"
                stroke={COLORS[ci % COLORS.length]}
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}

            {hp && (
              <g pointerEvents="none">
                <line x1={hx} x2={hx} y1={PT} y2={PT + plotH} stroke="var(--yellow)" strokeDasharray="3 3" opacity="0.7" />
                {active.map((ci) => {
                  const v = hp.v[ci];
                  return v === null ? null : (
                    <circle
                      key={cols[ci].name}
                      cx={hx}
                      cy={y(ci, v)}
                      r="4"
                      fill={COLORS[ci % COLORS.length]}
                      stroke="var(--panel)"
                      strokeWidth="1.5"
                    />
                  );
                })}
                <rect x={bx} y={PT + 4} width={boxW} height={boxH} rx="8" fill="var(--panel)" stroke="var(--line-strong)" />
                <text x={bx + 10} y={PT + 20} fill="var(--text)" fontSize="11" fontWeight="700">
                  {fmtTs(hp.t)}
                </text>
                {active.map((ci, k) => (
                  <g key={cols[ci].name}>
                    <circle cx={bx + 14} cy={PT + 33 + k * 16} r="4" fill={COLORS[ci % COLORS.length]} />
                    <text x={bx + 24} y={PT + 37 + k * 16} fill="var(--text)" fontSize="11">
                      {cols[ci].name}: {hp.v[ci] ?? "-"} {cols[ci].unit}
                    </text>
                  </g>
                ))}
              </g>
            )}
          </svg>
        </>
      )}
    </div>
  );
}

/* ---------- Komponen ---------- */
export default function ExportPanel({ onExpired }: { onExpired: () => void }) {
  const [sensors, setSensors] = useState<Sensor[]>([]);
  const [name, setName] = useState("all");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [table, setTable] = useState<Table | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    setStart(wibDate());
    setEnd(wibDate());

    getSensors()
      .then((s) => setSensors(s.filter((x) => x.isActive !== false)))
      .catch((e) => setErr(errText(e)));
  }, []);

  // Pratinjau dibersihkan jika filter berubah
  useEffect(() => {
    setTable(null);
  }, [name, start, end]);

  const valid = !!name && !!start && !!end && start <= end;

  // Nama sensor unik (satu kolom per nama sensor)
  const sensorNames = [...new Set(sensors.map((s) => s.name))];

  async function fetchTable(): Promise<Table | null> {
    const names = name === "all" ? sensorNames : [name];
    if (names.length === 0) {
      setErr("Belum ada sensor aktif yang dapat ditampilkan.");
      return null;
    }
    return loadTable(names, start, end);
  }

  async function run(action: (tb: Table) => void, keep = false) {
    setBusy(true);
    setErr("");
    try {
      const tb = (keep ? null : table) ?? (await fetchTable());
      if (!tb) return;
      setTable(tb);
      action(tb);
    } catch (e) {
      if (e instanceof Error && e.message === "UNAUTHORIZED") onExpired();
      else setErr(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const safeName = name === "all" ? "semua-sensor" : name.replace(/[^\w-]+/g, "_");
  const show = () => run(() => {}, true);
  const handleDownloadCsv = () =>
    run((tb) => saveBlob(buildCsv(tb), `${safeName}_${start}_${end}.csv`));
  const handleDownloadExcel = () =>
    run((tb) => saveBlob(buildXlsx(tb), `${safeName}_${start}_${end}.xlsx`));

  return (
    <section className="panel" id="unduh">
      <style>{CSS}</style>
      <h2>Ekspor & Riwayat Data Sensor</h2>
      <p className="meta">
        Pilih sensor dan rentang tanggal (WIB). Setiap baris memuat seluruh nilai sensor pada waktu rekam yang sama.
        Anda dapat melihat pratinjau data atau langsung mengunduh laporan dalam format CSV dan Excel (.xlsx).
      </p>

      <div className="form">
        <label>
          Pilihan Sensor
          <select value={name} onChange={(e) => setName(e.target.value)}>
            <option value="all">Semua Sensor (all)</option>
            {sensorNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <label>
          Dari tanggal
          <input type="date" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label>
          Sampai tanggal
          <input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} />
        </label>
      </div>

      <div className="row">
        <button
          className="btn ghost sm"
          type="button"
          onClick={() => {
            setStart(wibDate());
            setEnd(wibDate());
          }}
        >
          Hari ini
        </button>
        <button
          className="btn ghost sm"
          type="button"
          onClick={() => {
            setStart(wibDate(6));
            setEnd(wibDate());
          }}
        >
          7 hari terakhir
        </button>
        <button className="btn sm" type="button" disabled={!valid || busy} onClick={show}>
          {busy ? "Memuat…" : "Pratinjau Data"}
        </button>
        <button className="btn sm" type="button" disabled={!valid || busy} onClick={handleDownloadCsv}>
          Unduh CSV
        </button>
        <button className="btn sm" type="button" disabled={!valid || busy} onClick={handleDownloadExcel}>
          Unduh Excel (.xlsx)
        </button>
      </div>

      {err && (
        <p className="msg err" role="alert">
          {err}
        </p>
      )}

      {table && table.rows.length === 0 && (
        <p className="msg">Tidak ada data sensor pada rentang tanggal ini. Ubah tanggal lalu coba lagi.</p>
      )}

      {table && table.rows.length > 0 && (
        <>
          <SensorChart table={table} />
          <p className="meta" style={{ margin: "16px 0 8px" }}>
            Menampilkan {Math.min(table.rows.length, PREVIEW_LIMIT)} dari total {table.rows.length} baris data.
            File unduhan memuat semua baris.
          </p>
          <div className="tablebox" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  {["No", HEAD_TIME, ...table.cols.map(headerOf)].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.slice(0, PREVIEW_LIMIT).map((r, k) => (
                  <tr key={r.t}>
                    <td>{k + 1}</td>
                    <td>{fmtTs(r.t)}</td>
                    {r.v.map((v, i) => (
                      <td key={i}>{v ?? "-"}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}