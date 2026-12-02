const chatbot = (paths: string[]) => paths.map(path => '/chatbot' + path);

export const botOperations = {
  'crm:admin': {
    GET: chatbot([
      '/assistants', '/assistants/:id', '/assistants/:id/revisions', '/assistants/:id/revisions/:id',
      '/capabilities', '/assistant-resource-options', '/skills', '/skills/:id/revisions',
      '/documents', '/documents/:id/versions', '/documents/versions/:id/preview',
      '/lessons', '/mcp-connections', '/accounts', '/bots', '/bots/:id', '/bot-options',
      '/bots/:id/pending', '/quota', '/draft-replay-operations/:id', '/draft-replay-runs/:id/trace',
    ]),
    POST: chatbot([
      '/assistants', '/assistants/:id/publish', '/skills', '/documents', '/documents/:id/versions',
      '/documents/versions/:id/retry', '/documents/versions/:id/publish', '/documents/versions/:id/revoke',
      '/lessons', '/lessons/:id/publish', '/lessons/:id/revoke', '/mcp-connections', '/mcp-connections/:id/test',
      '/bots', '/bots/:id/enable', '/bots/:id/disable', '/bots/:id/feedback', '/bots/:id/draft-replay-operations',
    ]),
    PUT: chatbot(['/assistants/:id', '/skills/:id', '/lessons/:id', '/quota']),
    PATCH: chatbot(['/mcp-connections/:id', '/bots/:id']),
    DELETE: chatbot(['/assistants/:id', '/bots/:id']),
  },
  'crm:read': {
    GET: chatbot(['/available-assistants', '/assistants/:id/sessions', '/sessions/:id/messages',
      '/threads/:id/control', '/threads/:id/drafts', '/assistance', '/runs/:id/proposals']),
  },
  'crm:write': {
    POST: chatbot(['/assistants/:id/sessions', '/sessions/:id/messages', '/drafts/:id/approve',
      '/drafts/:id/dismiss', '/assistance/:id/approve', '/deliveries/:id/reconcile', '/runs/:id/operations/:id/approve']),
    PATCH: chatbot(['/threads/:id/control']),
  },
} as const;
