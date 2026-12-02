import type ExcelJS from 'exceljs';

export const reportSheetLayouts = {
  messages: {
    name: 'Tin nhắn',
    columns: [
      { header: 'Ngày', key: 'date', width: 15 },
      { header: 'Đã gửi', key: 'sent', width: 12 },
      { header: 'Đã nhận', key: 'received', width: 12 },
      { header: 'Tổng', key: 'total', width: 12 },
    ],
  },
  contacts: {
    name: 'Liên hệ',
    columns: [
      { header: 'Ngày', key: 'date', width: 15 },
      { header: 'Liên hệ mới', key: 'count', width: 15 },
    ],
  },
  appointments: {
    name: 'Lịch hẹn',
    columns: [
      { header: 'Trạng thái', key: 'status', width: 20 },
      { header: 'Số lượng', key: 'count', width: 12 },
    ],
  },
} satisfies Record<string, { name: string; columns: Partial<ExcelJS.Column>[] }>;

export type BasicReportType = keyof typeof reportSheetLayouts;

export function buildReportSheet(workbook: ExcelJS.Workbook, type: BasicReportType, rows: object[]) {
  const { name, columns } = reportSheetLayouts[type];
  const sheet = workbook.addWorksheet(name);
  sheet.columns = columns;
  sheet.addRows(rows);
}
