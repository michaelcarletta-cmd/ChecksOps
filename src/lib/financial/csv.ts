import { saveFileOrToast } from "@/lib/saveFileOrToast";

type Cell = string | number | null | undefined;

export function downloadCsv(filename: string, rows: Cell[][]) {
  const escape = (c: Cell) => {
    const s = c === null || c === undefined ? "" : String(c);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = rows.map((r) => r.map(escape).join(",")).join("\n");
  saveFileOrToast(csv, filename, "text/csv;charset=utf-8;");
}
