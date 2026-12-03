import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { organizationPatGroups } from '../src/modules/mcp-auth/pat-organization-catalog.js';
import { getMcpOperation } from '../src/modules/mcp-auth/operation-policy.js';
import { writeDisposition } from '../src/modules/mcp-auth/write-operation-policy.js';

const tools = organizationPatGroups.flatMap(group => group.tools);

describe('organization PAT catalog', () => {
  it('groups workspace-wide and nick-bound tools separately', () => {
    for (const group of organizationPatGroups) {
      for (const tool of group.tools.filter(tool => !tool.webPath)) {
        expect(!!tool.nick, tool.name).toBe(!!group.accountBound);
      }
    }
  });

  it('classifies each new Phase 04 tool once with its actual scope and canonical REST routes', () => {
    // Phase 04 inventory, excluding the existing empty-trash approval.
    const baseline = organizationPatGroups.filter(group => !group.id.startsWith('customer-card-profiles-')).flatMap(group => group.tools);
    expect(new Set(tools.map(tool => tool.name)).size).toBe(194);
    expect(baseline).toHaveLength(189);
    const entries = baseline.map(tool => `${tool.name} ${tool.scope}`).sort();
    expect(createHash('sha256').update(entries.join('\n')).digest('hex'))
      .toBe('dc8da171188d87a6e2a3d6f0322b45e986f2422cffbb2e4a68a3b2e3d114b717');
    for (const tool of tools) {
      expect(tool.operations.length, tool.name).toBeGreaterThan(0);
      for (const operation of tool.operations) {
        const [method, template] = operation.split(' ');
        const rule = getMcpOperation({ method, url: template!.replaceAll(':id', 'fixture') }, template);
        expect(rule?.path, `${tool.name} ${operation}`).toBe(template);
        expect(rule?.scope, `${tool.name} ${operation}`).toBe(tool.scope);
        if (!tool.webPath) expect(writeDisposition(method!, template!, 'pat'), tool.name).not.toBe('deny');
      }
    }
  });

  it('keeps employee escalation, external sync, bulk media and customer merge on the authenticated web', () => {
    for (const name of ['update_crm_employee', 'assign_crm_employee_permission_group', 'sync_crm_integration',
      'test_crm_webhook', 'save_crm_media_batch', 'merge_crm_contact_into_parent']) {
      expect(tools.find(tool => tool.name === name)?.webPath, name).toMatch(/^\//);
    }
    for (const name of ['get_my_crm_profile', 'list_crm_employee_directory', 'list_crm_media', 'edit_crm_media']) {
      expect(tools.find(tool => tool.name === name)?.webPath, name).toBeUndefined();
    }
  });
});
