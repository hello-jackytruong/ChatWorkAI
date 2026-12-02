import { patTool, webOnlyPatTool, type Grant, type PatGroup } from './pat-catalog-types.js';

const read = 'crm:read';
const write = 'crm:write';
const admin = 'crm:admin';
const bot = [['chatbot', 'access']] as const;
const botEdit = [['chatbot', 'edit']] as const;
const agent = [['chatbot_agent', 'access']] as const;
const knowledge = [['chatbot_knowledge', 'access']] as const;
const history = [['chatbot_history', 'access'], ['conversation', 'access']] as const;
const ai = [['ai', 'access']] as const;
const aiEdit = [['ai', 'edit']] as const;
const aiConversation = [...ai, ['conversation', 'access']] as const;
const inbox = [...bot, ['conversation', 'access']] as const;
const connection = [['mcp', 'edit']] as const;
const knowledgeManage = [['chatbot_knowledge', 'edit'], ['chatbot_publish', 'access']] as const;
const nickRead = { nick: { permission: 'read' } } as const;
const nickChat = { nick: { permission: 'chat' } } as const;
const nickAdmin = { nick: { permission: 'admin' } } as const;
const conversationNick = { nick: { permission: 'read', segment: 5, viaConversation: true } } as const;
const draftTrialGrants = [...history, ...botEdit, ...ai] as const;
const draftTrial = { ...nickAdmin, anyGrant: knowledgeManage } as const;

function adminBot(name: string, route: string, grants: readonly Grant[], options?: Parameters<typeof patTool>[4]) {
  return patTool(name, admin, [route.replace(' /', ' /chatbot/')], grants, options);
}

function channelHistory(name: string, route: string, grants: readonly Grant[] = history, writes = false) {
  return patTool(name, writes ? write : read, [route.replace(' /', ' /chatbot/')], grants, writes ? nickChat : nickRead);
}

export const assistantPatGroups: readonly PatGroup[] = [
  { id: 'chatbot_history', label: 'Đọc lịch sử chatbot của nick đã chọn', rollout: 'assistant', accountBound: true, personalOnly: true, tools: [
    channelHistory('list_chatbot_conversations', 'GET /history/conversations'),
    channelHistory('list_chatbot_runs', 'GET /runs'),
    channelHistory('get_chatbot_run', 'GET /runs/:id/summary'),
    channelHistory('get_chatbot_trace', 'GET /runs/:id/trace'),
    { ...channelHistory('get_chatbot_stats', 'GET /stats'), personalOnly: false },
    channelHistory('compare_chatbot_runs', 'GET /runs/:id/compare'),
    channelHistory('list_chatbot_cases', 'GET /runs/:id/cases'),
    channelHistory('get_chatbot_replay_operation', 'GET /replay-operations/:id'),
  ] },
  { id: 'chatbot_replay', label: 'Chạy lại và đánh giá chatbot theo nick', rollout: 'assistant', accountBound: true, personalOnly: true, tools: [
    channelHistory('create_chatbot_case', 'POST /runs/:id/cases', history, true),
    channelHistory('start_chatbot_replay', 'POST /runs/:id/replay-operations', [...history, ...ai], true),
    channelHistory('run_chatbot_case', 'POST /runs/:id/cases/:id/replay-operations', [...history, ...ai], true),
  ] },
  { id: 'chatbot_draft_trial', label: 'Thử bản nháp trợ lý theo nick', rollout: 'assistant', accountBound: true, personalOnly: true, tools: [
    adminBot('start_chatbot_draft_trial', 'POST /bots/:id/draft-replay-operations', draftTrialGrants, draftTrial),
    adminBot('get_chatbot_draft_trial', 'GET /draft-replay-operations/:id', draftTrialGrants, draftTrial),
    adminBot('get_chatbot_draft_trial_trace', 'GET /draft-replay-runs/:id/trace', draftTrialGrants, draftTrial),
  ] },
  { id: 'chatbot_assistants_read', label: 'Đọc cấu hình trợ lý và kỹ năng', rollout: 'assistant', tools: [
    adminBot('list_chatbot_assistants', 'GET /assistants', agent),
    adminBot('get_chatbot_assistant', 'GET /assistants/:id', agent),
    adminBot('list_chatbot_assistant_revisions', 'GET /assistants/:id/revisions', agent),
    adminBot('get_chatbot_assistant_revision', 'GET /assistants/:id/revisions/:id', agent),
    adminBot('list_chatbot_assistant_capabilities', 'GET /capabilities', agent),
    adminBot('list_chatbot_assistant_resources', 'GET /assistant-resource-options', agent),
    adminBot('list_chatbot_skills', 'GET /skills', agent),
    adminBot('list_chatbot_skill_revisions', 'GET /skills/:id/revisions', agent),
  ] },
  { id: 'chatbot_assistants_manage', label: 'Soạn và đề xuất xuất bản trợ lý', rollout: 'assistant', tools: [
    adminBot('create_chatbot_assistant', 'POST /assistants', [['chatbot_agent', 'create']]),
    adminBot('update_chatbot_assistant', 'PUT /assistants/:id', [['chatbot_agent', 'edit']]),
    adminBot('publish_chatbot_assistant', 'POST /assistants/:id/publish', [['chatbot_publish', 'access']]),
    webOnlyPatTool('archive_chatbot_assistant', admin, ['DELETE /chatbot/assistants/:id'], '/assistants/profiles'),
    adminBot('create_chatbot_skill', 'POST /skills', [['chatbot_agent', 'create']]),
    adminBot('update_chatbot_skill', 'PUT /skills/:id', [['chatbot_agent', 'edit']]),
  ] },
  { id: 'chatbot_sessions', label: 'Phiên chat riêng với trợ lý', rollout: 'assistant', tools: [
    patTool('list_available_chatbot_assistants', read, ['GET /chatbot/available-assistants'], [], { anyGrant: [...agent, ...bot] }),
    patTool('list_chatbot_assistant_sessions', read, ['GET /chatbot/assistants/:id/sessions'], agent, { personalOnly: true }),
    patTool('start_chatbot_assistant_session', write, ['POST /chatbot/assistants/:id/sessions'], agent, { personalOnly: true }),
    patTool('list_chatbot_session_messages', read, ['GET /chatbot/sessions/:id/messages'], agent, { personalOnly: true }),
    webOnlyPatTool('send_chatbot_session_message', write, ['POST /chatbot/sessions/:id/messages'], '/assistants/sessions'),
  ] },
  { id: 'chatbot_knowledge', label: 'Tài liệu và bài học theo phạm vi nick', rollout: 'assistant', accountBound: true, tools: [
    adminBot('list_chatbot_documents', 'GET /documents', knowledge, nickRead),
    adminBot('list_chatbot_document_versions', 'GET /documents/:id/versions', knowledge, nickRead),
    patTool('upload_chatbot_document', admin, ['POST /chatbot/documents', 'POST /chatbot/documents/:id/versions'],
      [['chatbot_knowledge', 'create'], ['chatbot_knowledge', 'edit']], nickRead),
    adminBot('preview_chatbot_document', 'GET /documents/versions/:id/preview', knowledge, nickRead),
    adminBot('retry_chatbot_document_ingestion', 'POST /documents/versions/:id/retry', [['chatbot_knowledge', 'edit']], nickRead),
    webOnlyPatTool('publish_chatbot_document', admin, ['POST /chatbot/documents/versions/:id/publish'], '/assistants/documents'),
    webOnlyPatTool('revoke_chatbot_document', admin, ['POST /chatbot/documents/versions/:id/revoke'], '/assistants/documents'),
    adminBot('list_chatbot_lessons', 'GET /lessons', knowledge, nickRead),
    adminBot('create_chatbot_lesson', 'POST /lessons', [['chatbot_knowledge', 'create']], nickRead),
    adminBot('update_chatbot_lesson', 'PUT /lessons/:id', [['chatbot_knowledge', 'edit']], nickRead),
    webOnlyPatTool('publish_chatbot_lesson', admin, ['POST /chatbot/lessons/:id/publish'], '/assistants/lessons'),
    webOnlyPatTool('revoke_chatbot_lesson', admin, ['POST /chatbot/lessons/:id/revoke'], '/assistants/lessons'),
  ] },
  { id: 'chatbot_mcp_connections', label: 'Kiểm tra kết nối MCP của trợ lý', rollout: 'assistant', tools: [
    adminBot('list_chatbot_mcp_connections', 'GET /mcp-connections', connection),
    webOnlyPatTool('configure_chatbot_mcp_connection', admin, ['POST /chatbot/mcp-connections'], '/assistants/connections'),
    adminBot('update_chatbot_mcp_connection', 'PATCH /mcp-connections/:id', [...connection, ['chatbot_agent', 'edit']]),
    adminBot('test_chatbot_mcp_connection', 'POST /mcp-connections/:id/test', [...connection, ...agent]),
  ] },
  { id: 'chatbot_bots_read', label: 'Đọc Bot trực và hàng chờ theo nick', rollout: 'assistant', accountBound: true, tools: [
    adminBot('list_chatbot_bot_accounts', 'GET /accounts', inbox, nickRead),
    adminBot('list_chatbot_bots', 'GET /bots', inbox, nickRead),
    adminBot('get_chatbot_bot', 'GET /bots/:id', bot, nickAdmin),
    adminBot('list_chatbot_bot_options', 'GET /bot-options', inbox, nickAdmin),
    adminBot('list_chatbot_bot_pending_chats', 'GET /bots/:id/pending', inbox, nickAdmin),
  ] },
  { id: 'chatbot_bots_manage', label: 'Quản lý Bot trực theo nick', rollout: 'assistant', accountBound: true, tools: [
    adminBot('create_chatbot_bot', 'POST /bots', [['chatbot', 'create'], ['conversation', 'access']], nickAdmin),
    adminBot('update_chatbot_bot', 'PATCH /bots/:id', [...botEdit, ['conversation', 'access']], nickAdmin),
    adminBot('enable_chatbot_bot', 'POST /bots/:id/enable', botEdit, nickAdmin),
    adminBot('disable_chatbot_bot', 'POST /bots/:id/disable', botEdit, nickAdmin),
    webOnlyPatTool('archive_chatbot_bot', admin, ['DELETE /chatbot/bots/:id'], '/assistants/bots'),
    adminBot('record_chatbot_bot_feedback', 'POST /bots/:id/feedback', [...botEdit, ...history], nickAdmin),
  ] },
  { id: 'chatbot_inbox', label: 'Bot trực trong hộp thư theo nick', rollout: 'assistant', accountBound: true, tools: [
    patTool('get_chatbot_thread_control', read, ['GET /chatbot/threads/:id/control'], inbox, conversationNick),
    webOnlyPatTool('update_chatbot_thread_control', write, ['PATCH /chatbot/threads/:id/control'], '/chat'),
    patTool('list_chatbot_thread_drafts', read, ['GET /chatbot/threads/:id/drafts'], inbox, conversationNick),
    webOnlyPatTool('approve_chatbot_reply_draft', write, ['POST /chatbot/drafts/:id/approve'], '/chat'),
    patTool('dismiss_chatbot_reply_draft', write, ['POST /chatbot/drafts/:id/dismiss'], [...inbox, ['conversation', 'edit']], nickChat),
    channelHistory('list_chatbot_assistance', 'GET /assistance'),
    webOnlyPatTool('approve_chatbot_assistance', write, ['POST /chatbot/assistance/:id/approve'], '/assistants/history'),
    channelHistory('list_chatbot_crm_proposals', 'GET /runs/:id/proposals'),
    webOnlyPatTool('approve_chatbot_crm_proposal', write, ['POST /chatbot/runs/:id/operations/:id/approve'], '/assistants/history'),
    webOnlyPatTool('reconcile_chatbot_delivery', write, ['POST /chatbot/deliveries/:id/reconcile'], '/chat'),
  ] },
  { id: 'chatbot_quota', label: 'Hạn mức Bot trực', rollout: 'assistant', tools: [
    adminBot('get_chatbot_quota', 'GET /quota', bot),
    adminBot('update_chatbot_quota', 'PUT /quota', botEdit),
  ] },
  { id: 'internal_ai_settings', label: 'Cấu hình AI Chat nội bộ', rollout: 'assistant', tools: [
    patTool('list_ai_providers', admin, ['GET /ai/providers'], aiEdit),
    patTool('list_ai_provider_models', admin, ['GET /ai/providers/:id/models'], aiEdit),
    patTool('get_ai_config', admin, ['GET /ai/config'], aiEdit),
    patTool('update_ai_config', admin, ['PUT /ai/config'], aiEdit),
    patTool('get_ai_usage', admin, ['GET /ai/usage'], [['ai_usage', 'access']]),
    patTool('get_ai_assistant_config', admin, ['GET /ai/assistant-config'], aiEdit),
    patTool('update_ai_assistant_config', admin, ['PUT /ai/assistant-config'], aiEdit),
  ] },
  { id: 'internal_ai_utilities', label: 'Định dạng nội dung bằng AI', rollout: 'assistant', tools: [
    patTool('format_ai_rich_text', write, ['POST /ai/format-rich'], aiConversation),
  ] },
  { id: 'internal_ai_conversation', label: 'Tác vụ AI trên hội thoại theo nick', rollout: 'assistant', accountBound: true, tools: [
    patTool('suggest_ai_reply', write, ['POST /ai/suggest'], aiConversation, nickRead),
    patTool('summarize_ai_conversation', write, ['POST /ai/summarize/:id'], aiConversation, conversationNick),
    patTool('analyze_ai_sentiment', write, ['POST /ai/sentiment/:id'], aiConversation, conversationNick),
    patTool('draft_ai_sales_handoff', write, ['POST /ai/sales-handoff-message'], [['contact', 'access']], nickRead),
    patTool('apply_ai_suggestion', write, ['PATCH /contacts/:id/apply-ai-suggestion'], [...aiConversation, ['contact', 'edit']], nickRead),
  ] },
];
