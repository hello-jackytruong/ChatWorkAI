import { describe, expect, it } from 'vitest';
import { catalogApp } from './chatbot-assistant-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')(
  'assistant catalog over authenticated HTTP and PostgreSQL',
  () => {
    const fixture = catalogApp();
    it('offers editable template text and leaves published guidance unchanged when saving a draft', async () => {
      const { call } = fixture;
      const page = await call('GET', '/assistant-prompt-templates');
      expect(page.statusCode, page.body).toBe(200);
      const templates = page.json().items;
      expect(templates).toHaveLength(3);
      const template = templates.find((row: { id: string }) => row.id === 'contextual-customer-support');
      expect(template.instructions).toContain('{{reply.heart}}');
      expect((await call('GET', '/assistant-prompt-templates', undefined, 'member')).statusCode).toBe(403);

      const { id, revision } = (await call('POST', '/assistants', {
        name: 'Editable bot',
        provider: 'openai',
        model: 'gpt-4.1-mini',
        prompt: 'Chỉ tư vấn khóa học.',
      })).json();
      const published = (await call('POST', `/assistants/${id}/publish`, { expectedRevision: revision })).json();
      const custom = 'Chỉ gửi một lời chào ngắn. ' + template.instructions.trim();
      const saved = await call('PUT', `/assistants/${id}`, {
        expectedRevision: published.revision,
        prompt: custom,
      });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().prompt).toBe(custom);
      expect((await call('GET', `/assistants/${id}/revisions/${published.publishedRevisionId}`)).json().prompt)
        .toBe('Chỉ tư vấn khóa học.');
    });
    it('validates turn limits and pins them independently of subsequent edits', async () => {
      const create = { name: 'Giới hạn lượt', provider: 'openai', model: 'gpt-4.1-mini' };
      for (const value of [0, -1, 1.2, '3', 7]) {
        expect((await fixture.call('POST', '/assistants', { ...create, maxModelCalls: value })).statusCode).toBe(422);
      }
      expect((await fixture.call('POST', '/assistants', { ...create, maxToolCalls: 21 })).statusCode).toBe(422);
      const defaults = await fixture.call('POST', '/assistants', create);
      expect(defaults.json()).toMatchObject({ maxModelCalls: null, maxToolCalls: null, customerProfiles: false });
      const draft = (await fixture.call('POST', '/assistants', { ...create, maxModelCalls: 3, maxToolCalls: 0 })).json();
      const publish = (await fixture.call('POST', '/assistants/' + draft.id + '/publish', { expectedRevision: draft.revision })).json();
      const changed = (await fixture.call('PUT', '/assistants/' + draft.id, {
        expectedRevision: publish.revision, maxModelCalls: null,
      })).json();
      expect(changed).toMatchObject({ maxModelCalls: null, maxToolCalls: 0 });
      expect((await fixture.call('GET', '/assistants/' + draft.id + '/revisions/' + publish.publishedRevisionId)).json())
        .toMatchObject({ maxModelCalls: 3, maxToolCalls: 0 });
    });
    it('publishes a pinned skill, preserves revisions, rejects conflicting or foreign writes', async () => {
      const { call } = fixture;
      const skill = await call('POST', '/skills', { name: 'HSK', instructions: 'Không tự đặt học phí.' });
      expect(skill.statusCode).toBe(201);
      const draft = await call('POST', '/assistants', {
        name: 'Tư vấn',
        provider: 'openai',
        model: 'gpt-4.1-mini',
        skillRevisionIds: [skill.json().revisionId],
      });
      expect(draft.statusCode).toBe(201);
      const { id, revision } = draft.json();
      const first = await call('POST', `/assistants/${id}/publish`, { expectedRevision: revision });
      expect(first.statusCode, first.body).toBe(200);
      const v1 = first.json();
      const edits = await Promise.all(
        ['A', 'B'].map((name) => call('PUT', `/assistants/${id}`, { name, expectedRevision: v1.revision })),
      );
      expect(edits.map((e) => e.statusCode).sort()).toEqual([200, 409]);
      expect((await call('GET', `/assistants/${id}`, undefined, 'foreign')).statusCode).toBe(404);
      expect((await call('GET', `/assistants/${id}/revisions/${v1.publishedRevisionId}`)).json().name).toBe(
        'Tư vấn',
      );
      const { compileAssistant } = await import('../src/modules/chatbot/catalog/service.js');
      expect((await compileAssistant(fixture.org(), id, v1.publishedRevisionId)).instructions).toContain(
        'Không tự đặt học phí.',
      );
      await call('PUT', `/skills/${skill.json().id}`, {
        expectedRevision: skill.json().revision,
        enabled: false,
      });
      await expect(compileAssistant(fixture.org(), id)).rejects.toMatchObject({ statusCode: 422 });
    });
    it('rejects an unsupported reasoning/tool combination at publish and blocks member administration', async () => {
      const draft = await fixture.call('POST', '/assistants', {
        name: 'Sales',
        provider: 'openai',
        model: 'gpt-4.1-mini',
        reasoning: 'high',
      });
      expect(draft.statusCode).toBe(201);
      expect(
        (
          await fixture.call('POST', `/assistants/${draft.json().id}/publish`, {
            expectedRevision: draft.json().revision,
          })
        ).statusCode,
      ).toBe(422);
      expect((await fixture.call('POST', '/assistants', { name: 'hidden' }, 'member')).statusCode).toBe(403);
    });
  },
);
