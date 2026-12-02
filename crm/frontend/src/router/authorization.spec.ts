import { describe, expect, it } from 'vitest';
import { allowedAssistantPages } from './chatbot-access';

describe('assistant workspace permissions', () => {
  it('does not open the assistant workspace through generic settings or conversation access', () => {
    expect(allowedAssistantPages(resource => ['settings', 'conversation'].includes(resource))).toEqual([]);
  });

  it('shows documentation and history only with their own permissions', () => {
    const pages = allowedAssistantPages(resource => ['chatbot_knowledge', 'chatbot_history'].includes(resource));
    expect(pages.map(page => page.path)).toEqual(['documents', 'lessons', 'history']);
  });
});
