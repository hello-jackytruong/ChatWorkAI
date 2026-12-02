/**
 * google-sheets.ts — Export contacts to Google Sheets via Sheets API v4.
 * Config shape: { spreadsheetId: string, apiKey: string, sheetName?: string }
 * Uses simple API key auth for public/shared sheets.
 */
import { prisma } from '../../../shared/database/prisma-client.js';

interface SheetConfig {
  spreadsheetId?: string;
  apiKey?: string;
  sheetName?: string;
}

export async function syncGoogleSheets(
  orgId: string,
  config: SheetConfig,
): Promise<{ direction: 'export'; recordCount: number; status: 'success' | 'partial' | 'failed'; errorMessage?: string }> {
  const { spreadsheetId, apiKey, sheetName = 'Contacts' } = config;

  if (!spreadsheetId || !/^[\w-]+$/.test(spreadsheetId) || !apiKey) {
    return { direction: 'export', recordCount: 0, status: 'failed', errorMessage: 'Missing spreadsheetId or apiKey' };
  }

  // Fetch org contacts
  const contacts = await prisma.contact.findMany({
    where: { orgId },
    orderBy: { createdAt: 'desc' },
    take: 5000,
  });

  if (contacts.length === 0) {
    return { direction: 'export', recordCount: 0, status: 'success' };
  }

  // Build rows: header + data
  const header = ['ID', 'Họ tên', 'SĐT', 'Email', 'Nguồn', 'Trạng thái', 'Ghi chú', 'Ngày tạo'];
  const rows = contacts.map((c: any) => [
    c.id,
    c.fullName ?? '',
    c.phone ?? '',
    c.email ?? '',
    c.source ?? '',
    c.status ?? '',
    c.notes ?? '',
    c.createdAt.toISOString(),
  ]);

  const values = [header, ...rows];

  try {
    const range = `${sheetName}!A1`;
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=RAW&key=${encodeURIComponent(apiKey)}`;

    const response = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ range, majorDimension: 'ROWS', values }),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });

    if (!response.ok) {
      await response.body?.cancel();
      return { direction: 'export', recordCount: 0, status: 'failed', errorMessage: `Sheets API ${response.status}` };
    }
    await response.body?.cancel();
    return { direction: 'export', recordCount: contacts.length, status: 'success' };
  } catch {
    return { direction: 'export', recordCount: 0, status: 'failed' };
  }
}
