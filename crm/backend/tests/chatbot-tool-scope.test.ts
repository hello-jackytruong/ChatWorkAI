import { expect, it } from 'vitest';
it('intersects configuration with the granted tool level and ignores unknown tools', async () => {
  const module = await import('../src/modules/chatbot/engine/tools.js');
  const allow = [
    'list_documents',
    'search_documents',
    'read_document',
    'add_contact_note',
    'create_appointment',
    'send_message',
  ];
  expect(module.visibleTools('read_docs', allow, ['add_contact_note', 'create_appointment'])).toEqual(
    allow.slice(0, 3),
  );
  expect(module.visibleTools('suggest', allow, [])).toEqual([]);
  expect(module.visibleTools('full', allow, [])).toEqual(allow.slice(0, 3));
});
