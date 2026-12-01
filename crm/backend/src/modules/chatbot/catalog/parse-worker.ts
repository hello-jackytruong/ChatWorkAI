// Runs in a resource-limited worker so malformed uploads cannot block HTTP handlers.
import { parentPort, workerData } from 'node:worker_threads';
import { once } from 'node:events';
import yauzl from 'yauzl';
import ExcelJS from 'exceljs';

type Chunk = { text: string; locator: Record<string, number | string> };
const chunks: Chunk[] = [];
function push(text: string, locator: Chunk['locator']) {
  text = text.trim();
  for (let i = 0; i < text.length; i += 1200) {
    if (chunks.length >= 1500) throw Error('Tài liệu quá lớn.');
    chunks.push({ text: text.slice(i, i + 1200), locator });
  }
}
async function pdf(data: Uint8Array) {
  if (Buffer.from(data.subarray(0, 5)).toString() !== '%PDF-') throw Error('Tệp PDF không hợp lệ.');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const load = getDocument({
    data,
    disableFontFace: true,
    useSystemFonts: false,
    useWorkerFetch: false,
    verbosity: 0,
  });
  try {
    const doc = await load.promise;
    if (doc.numPages > 250) throw Error('PDF quá 250 trang.');
    for (let page = 1; page <= doc.numPages; page++) {
      const p = await doc.getPage(page);
      const content = await p.getTextContent();
      push(content.items.map((i) => ('str' in i ? i.str : '')).join(' '), { page });
      p.cleanup();
    }
  } finally {
    await load.destroy();
  }
  if (!chunks.length) throw Error('PDF không có lớp chữ. Hãy tải bản có văn bản.');
}
async function inspectZip(data: Buffer) {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.fromBuffer(data, { lazyEntries: true }, (err, z) => (err ? reject(err) : resolve(z!))),
  );
  let inflated = 0;
  try {
    if (zip.entryCount > 1000) throw Error('XLSX chứa quá nhiều mục.');
    for (let i = 0; i < zip.entryCount; i++) {
      const event = once(zip, 'entry');
      zip.readEntry();
      const [entry] = (await event) as [yauzl.Entry];
      if (entry.isEncrypted() || entry.uncompressedSize > 16 * 1024 * 1024 - inflated)
        throw Error('XLSX vượt giới hạn giải nén.');
      if (entry.fileName.endsWith('/')) continue;
      const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
        zip.openReadStream(entry, (err, s) => (err ? reject(err) : resolve(s!))),
      );
      for await (const part of stream) {
        inflated += part.length;
        if (inflated > 16 * 1024 * 1024) throw Error('XLSX vượt giới hạn giải nén.');
      }
    }
  } finally {
    zip.close();
  }
}
async function xlsx(data: Buffer) {
  await inspectZip(data);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(data as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  for (const sheet of workbook.worksheets) {
    if (sheet.state !== 'visible') continue;
    if (sheet.rowCount > 12000 || sheet.columnCount > 128) throw Error('Bảng tính vượt giới hạn hàng/cột.');
    const headers = sheet.getRow(1);
    sheet.eachRow((row, index) => {
      if (index === 1) return;
      const cells: string[] = [];
      row.eachCell((c, col) => {
        if (!c.text.trim()) return;
        const name = headers.getCell(col).text.trim();
        if (!name) throw Error('Cột có dữ liệu thiếu tiêu đề.');
        cells.push(name + ': ' + c.text);
      });
      push(cells.join(' | '), { sheet: sheet.name, row: index });
    });
  }
  if (!chunks.length) throw Error('Bảng tính cần có tiêu đề và ít nhất một dòng dữ liệu.');
}
try {
  const data = Buffer.from(workerData.data);
  if (workerData.kind === 'pdf') await pdf(new Uint8Array(data));
  else await xlsx(data);
  parentPort!.postMessage({ chunks });
} catch (err) {
  const message = err instanceof Error ? err.message : '';
  parentPort!.postMessage({
    error: /^(PDF|XLSX|Tệp|Tài liệu|Cột|Bảng tính)/.test(message) ? message : 'Không đọc được cấu trúc tệp.',
  });
}
