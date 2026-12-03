import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, segment, tool, type CrmClient, type McpScope } from './client.ts';
type RestRequest = NonNullable<Parameters<CrmClient>[1]>;
type QueryValue = NonNullable<RestRequest['query']>[string] | readonly string[];

export const title = z.string().trim().min(1).max(160);
export const text = (max: number) => z.string().trim().min(1).max(max);
export const confirmation = z.literal(true);
export const limit = z.number().int().min(1).max(100).default(20);
export const paging = { page: z.number().int().min(1).max(1000).default(1), limit };
export const order = z.number().int().min(0).max(100_000);
export const nameList = (max = 50) => z.array(title.refine(value => !value.includes(','))).max(max);
export const ids = (max = 50, min = 1) => z.array(id).min(min).max(max).refine(values => new Set(values).size === values.length);
export const dates = { dateFrom: z.iso.date().optional(), dateTo: z.iso.date().optional() };
const stripUndefined = (value: Record<string, QueryValue>) => Object.fromEntries(
  Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, Array.isArray(item) ? item.join(',') : item]),
) as RestRequest['query'];
const pathPart = (value: string | number) => segment(String(value));

export function checkPeriod(from?: string, to?: string) {
  if (from && to) {
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    if (days < 0 || days >= 366) throw new Error('Choose an inclusive date range of at most 366 days.');
  }
}

export const maxInlineBytes = 512 * 1024;
export const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const artifact = z.object({
  filename: z.string().min(1).max(200).regex(/^[^\x00-\x1f\x7f/\\]+$/),
  mimeType: z.string().max(120),
  size: z.number().int().min(1).max(maxInlineBytes),
  data: z.base64().max(Math.ceil(maxInlineBytes / 3) * 4),
});

export function crmArtifact(webPath: '/media' | '/contacts', mimeTypes: readonly string[], xlsx = false) {
  const handoff = z.object({
    webPath: z.literal(webPath), instruction: text(300),
    ...(xlsx ? { contactId: id } : { assetId: id }),
  });
  return (response: unknown) => {
    const handoffResult = handoff.safeParse(response);
    if (handoffResult.success) return handoffResult.data;
    const result = artifact.safeParse(response);
    if (!result.success || !mimeTypes.includes(result.data.mimeType)) {
      throw new Error('CRM returned an invalid or oversized file.');
    }
    const { size, data, filename } = result.data;
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length !== size || bytes.toString('base64') !== data ||
        (xlsx && (filename !== 'contact-activity.xlsx' || bytes.length < 4 || bytes.readUInt32BE() !== 0x504b0304))) {
      throw new Error('CRM returned invalid file bytes.');
    }
    return result.data;
  };
}

// Builds only the fixed REST route associated with a tool. Confirmation is a tool argument.
export function bindCrmTools(server: McpServer, crm: CrmClient) {
  const writesEnabled = !['0', 'false'].includes(process.env.MCP_CRM_MANAGEMENT_WRITES_ENABLED?.trim().toLowerCase() ?? '');
  type Scope = Extract<McpScope, 'crm:read' | 'crm:write' | 'crm:admin'>;
  function path(template: string, args: Record<string, unknown>) {
    return template.replace(/:(\w+)/g, (_, key: string) => {
      const value = args[key];
      if (typeof value !== 'string' && typeof value !== 'number') throw new Error('A route identifier is required.');
      return pathPart(value);
    });
  }
  return {
    read<S extends z.ZodRawShape>(name: string, description: string, route: string, shape: S,
      scope: Scope = 'crm:read', query?: (args: z.output<z.ZodObject<S>>) => Record<string, QueryValue>,
      project?: (response: unknown) => unknown) {
      tool(server, name, description, shape, async args => {
        const values = query ? stripUndefined(query(args)) : undefined;
        const result = await crm(path(route, args), values && Object.keys(values).length ? { query: values } : undefined);
        return project ? project(result) : result;
      }, true, false, scope);
    },
    action<S extends z.ZodRawShape>(name: string, description: string, route: string, method: NonNullable<RestRequest['method']>,
      shape: S, scope: Scope = 'crm:write', destructive = false,
      body?: (args: z.output<z.ZodObject<S>>) => RestRequest['body'], project?: (response: unknown) => unknown) {
      if (!writesEnabled && scope !== 'crm:read') return;
      tool(server, name, description, shape, async args => {
        const payload = body ? body(args) : undefined;
        const idempotencyKey = 'idempotencyKey' in args && typeof args.idempotencyKey === 'string' ? args.idempotencyKey : undefined;
        const result = await crm(path(route, args), {
          method,
          ...(payload !== undefined && { body: payload }),
          ...(idempotencyKey && { idempotencyKey }),
          ...(scope === 'crm:read' && { readOnly: true }),
        });
        return project ? project(result) : result;
      }, scope === 'crm:read', destructive, scope);
    },
  };
}
