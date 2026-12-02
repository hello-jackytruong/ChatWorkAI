export const assistantPages = [
  { path: 'profiles', label: 'Danh sách trợ lý', icon: 'mdi-account-cog-outline', resource: 'chatbot_agent' },
  { path: 'bots', label: 'Bot trực', icon: 'mdi-robot-happy-outline', resource: 'chatbot' },
  { path: 'skills', label: 'Kỹ năng', icon: 'mdi-lightning-bolt-outline', resource: 'chatbot_agent' },
  { path: 'documents', label: 'Tài liệu', icon: 'mdi-file-document-outline', resource: 'chatbot_knowledge' },
  { path: 'connections', label: 'Kết nối MCP', icon: 'mdi-connection', resource: 'mcp', action: 'edit' },
  { path: 'lessons', label: 'Bài học đã học', icon: 'mdi-book-open-page-variant-outline', resource: 'chatbot_knowledge' },
  { path: 'sessions', label: 'Chat riêng', icon: 'mdi-chat-processing-outline', resource: 'chatbot_agent' },
  { path: 'history', label: 'Lịch sử AI', icon: 'mdi-history', resource: 'chatbot_history' },
] as const;

export function allowedAssistantPages(canAccess: (resource: string, action?: string) => boolean) {
  return assistantPages.filter(page => canAccess(page.resource, 'action' in page ? page.action : undefined));
}
