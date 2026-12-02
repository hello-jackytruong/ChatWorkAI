import { patTool, webOnlyPatTool, type PatGroup } from './pat-catalog-types.js';

const read = 'crm:read';
const write = 'crm:write';
const admin = 'crm:admin';
const groupAdmin = 'group:admin';

const account = '/zalo-accounts/:id';
const friends = account + '/friends';
const profile = account + '/profile';
const groups = account + '/groups';
const group = groups + '/:id';
const polls = group + '/polls';
const scans = account + '/group-scans';
const sync = account + '/sync-operations';
const lists = '/customer-lists';
const list = lists + '/:id';
const entries = list + '/entries';
const entry = entries + '/:id';

const accountsPage = '/settings/channels/zalo';
const sdkPage = '/settings/channels/sdk-limits';
const groupsPage = '/groups';
const friendsPage = '/friends';
const marketingPage = '/marketing/lists';

const selectedNicks = { nick: { permission: 'read' } } as const;
const nickRead = { nick: { permission: 'read', segment: 4 } } as const;
const nickChat = { nick: { permission: 'chat', segment: 4 } } as const;
const nickAdmin = { nick: { permission: 'admin', segment: 4 } } as const;
const nickAccess = [['zalo_account', 'access']] as const;
const nickEdit = [...nickAccess, ['zalo_account', 'edit']] as const;
const friendRead = [...nickAccess, ['friend', 'access']] as const;
const listAccess = [['customer_list', 'access']] as const;
const listEdit = [...listAccess, ['customer_list', 'edit']] as const;

export const zaloPatGroups: readonly PatGroup[] = [
  { id: 'zalo_nicks_read', label: 'Đọc tài khoản Zalo đã chọn', rollout: 'zalo', accountBound: true, tools: [
    patTool('list_zalo_accounts', read, ['GET /zalo-accounts'], nickAccess, selectedNicks),
    patTool('get_zalo_nick_profile', read, ['GET ' + profile], nickAccess, nickRead),
    patTool('list_zalo_profile_avatars', read, ['GET ' + profile + '/avatars'], nickAccess, nickRead),
    webOnlyPatTool('list_archived_zalo_nicks', read, ['GET /zalo-accounts/archived'], accountsPage),
  ] },
  { id: 'zalo_friends_read', label: 'Đọc bạn bè của nick đã chọn', rollout: 'zalo', accountBound: true, tools: [
    patTool('list_zalo_friends', read, ['GET ' + friends + '-db'], friendRead, nickRead),
    patTool('list_live_zalo_friends', read, ['GET ' + friends], friendRead, nickRead),
    patTool('lookup_zalo_user_by_phone', read, ['POST ' + friends + '/lookup-by-phone'], friendRead, nickRead),
    patTool('search_zalo_friends', read, ['GET ' + friends + '-db', 'GET /friends-db/all-nicks'], friendRead, selectedNicks),
    patTool('list_online_zalo_friends', read, ['GET ' + friends + '/online'], friendRead, nickRead),
    patTool('list_zalo_friend_recommendations', read, ['GET ' + friends + '/recommendations'], friendRead, nickRead),
    patTool('list_sent_zalo_friend_requests', read, ['GET ' + friends + '/requests/sent'], friendRead, nickRead),
    patTool('list_zalo_friend_aliases', read, ['GET ' + friends + '/aliases'], friendRead, nickRead),
    patTool('get_zalo_friend_request_status', read, ['GET ' + friends + '/requests/:id/status'], friendRead, nickRead),
    patTool('get_zalo_user_presence', read, ['GET ' + profile + '/last-online/:id'], friendRead, nickRead),
  ] },
  { id: 'zalo_nicks_status', label: 'Đọc trạng thái đồng bộ của nick đã chọn', rollout: 'zalo', accountBound: true, tools: [
    patTool('get_zalo_sync_operation', read, ['GET ' + sync, 'GET ' + sync + '/:id'], nickAccess, nickRead),
  ] },
  { id: 'zalo_nicks_sync', label: 'Đồng bộ danh bạ của nick đã chọn', rollout: 'zalo', accountBound: true, tools: [
    patTool('sync_zalo_nicks', write, ['POST ' + sync], nickEdit, nickAdmin),
    webOnlyPatTool('sync_zalo_friends', write, ['POST ' + friends + '-db/sync'], friendsPage),
  ] },
  { id: 'zalo_nicks_manage', label: 'Quản lý tài khoản Zalo đã chọn', rollout: 'zalo', accountBound: true, tools: [
    patTool('update_zalo_nick_name', admin, ['PATCH ' + account + '/metadata'], nickEdit, nickAdmin),
    patTool('list_zalo_nick_access', admin, ['GET ' + account + '/access'], nickAccess, nickAdmin),
    webOnlyPatTool('update_zalo_nick_phone', admin, ['PUT ' + account + '/phone'], accountsPage),
    webOnlyPatTool('transfer_zalo_nick_owner', admin, ['PATCH ' + account + '/owner'], accountsPage),
    webOnlyPatTool('prepare_zalo_proxy_settings', admin, ['GET ' + account + '/proxy-settings'], accountsPage),
    webOnlyPatTool('clear_zalo_proxy', admin, ['PUT ' + account + '/proxy'], accountsPage),
    webOnlyPatTool('archive_zalo_nick', admin, ['DELETE ' + account], accountsPage),
    webOnlyPatTool('restore_zalo_nick', admin, ['POST ' + account + '/restore'], accountsPage),
    webOnlyPatTool('purge_empty_zalo_nick', admin, ['DELETE ' + account + '/purge-empty'], accountsPage),
    webOnlyPatTool('reconnect_saved_zalo_nick', admin, ['POST ' + account + '/reconnect'], accountsPage),
    webOnlyPatTool('run_zalo_nick_bulk_action', admin, ['POST /zalo-accounts/bulk-action'], accountsPage),
    webOnlyPatTool('grant_zalo_nick_access', admin, ['POST ' + account + '/access'], accountsPage),
    webOnlyPatTool('update_zalo_nick_access', admin, ['PUT ' + account + '/access/:id'], accountsPage),
    webOnlyPatTool('revoke_zalo_nick_access', admin, ['DELETE ' + account + '/access/:id'], accountsPage),
    webOnlyPatTool('update_zalo_nick_profile', admin, ['PATCH ' + profile], accountsPage),
    webOnlyPatTool('upload_zalo_profile_avatar', admin, ['POST ' + profile + '/avatar-upload'], accountsPage),
    webOnlyPatTool('reuse_zalo_profile_avatar', admin, ['POST ' + profile + '/avatars/:id/reuse'], accountsPage),
    webOnlyPatTool('delete_zalo_profile_avatar', admin, ['DELETE ' + profile + '/avatars/:id'], accountsPage),
    webOnlyPatTool('update_zalo_profile_presence', admin, ['PUT ' + profile + '/status'], accountsPage),
  ] },
  { id: 'zalo_nick_sdk_manage', label: 'Cài đặt giới hạn SDK của nick', rollout: 'zalo', accountBound: true, tools: [
    webOnlyPatTool('update_zalo_nick_sdk_limit', admin, ['PUT ' + account + '/sdk-limits'], sdkPage),
    webOnlyPatTool('reset_zalo_nick_sdk_limits', admin, ['DELETE ' + account + '/sdk-limits'], sdkPage),
  ] },
  { id: 'zalo_org_sdk_manage', label: 'Cài đặt giới hạn SDK của tổ chức', rollout: 'zalo', tools: [
    webOnlyPatTool('update_zalo_default_sdk_limit', admin, ['PUT /zalo-accounts/sdk-limits/org'], sdkPage),
  ] },
  { id: 'zalo_friends_manage', label: 'Tương tác với bạn bè Zalo', rollout: 'zalo', accountBound: true, tools: [
    webOnlyPatTool('send_zalo_friend_request', write, ['POST ' + friends + '/requests'], friendsPage),
    webOnlyPatTool('accept_zalo_friend_request', write, ['POST ' + friends + '/requests/:id/accept'], friendsPage),
    webOnlyPatTool('reject_zalo_friend_request', write, ['POST ' + friends + '/requests/:id/reject'], friendsPage),
    webOnlyPatTool('cancel_zalo_friend_request', write, ['DELETE ' + friends + '/requests/:id'], friendsPage),
    webOnlyPatTool('remove_zalo_friend', write, ['DELETE ' + friends + '/:id'], friendsPage),
    webOnlyPatTool('update_zalo_friend_alias', write, ['PUT ' + friends + '/:id/alias'], friendsPage),
    webOnlyPatTool('delete_zalo_friend_alias', write, ['DELETE ' + friends + '/:id/alias'], friendsPage),
    webOnlyPatTool('block_zalo_friend', write, ['POST ' + friends + '/:id/block'], friendsPage),
    webOnlyPatTool('unblock_zalo_friend', write, ['DELETE ' + friends + '/:id/block'], friendsPage),
    webOnlyPatTool('block_zalo_friend_feed', write, ['POST ' + friends + '/:id/block-feed'], friendsPage),
    webOnlyPatTool('unblock_zalo_friend_feed', write, ['DELETE ' + friends + '/:id/block-feed'], friendsPage),
  ] },
  { id: 'zalo_group_conversations', label: 'Mở hội thoại nhóm của nick đã chọn', rollout: 'zalo', accountBound: true, tools: [
    patTool('open_group_conversation', write, ['POST ' + group + '/ensure-conversation'],
      [...nickAccess, ['conversation', 'access'], ['conversation', 'edit']], nickChat),
  ] },
  { id: 'zalo_group_scan_read', label: 'Đọc kết quả quét nhóm của nick đã chọn', rollout: 'zalo', accountBound: true, tools: [
    patTool('get_zalo_group_scan', read, ['GET ' + scans + '/:id'], nickAccess, nickRead),
    patTool('list_zalo_group_scan_members', read, ['GET ' + scans + '/:id/members'], nickAccess, nickRead),
  ] },
  { id: 'zalo_group_scan_write', label: 'Quét thành viên nhóm của nick đã chọn', rollout: 'zalo', accountBound: true, tools: [
    patTool('start_zalo_group_scan', write, ['POST ' + scans], nickAccess, nickRead),
  ] },
  { id: 'zalo_groups_manage', label: 'Thay đổi nhóm Zalo', rollout: 'zalo', accountBound: true, tools: [
    webOnlyPatTool('create_group', groupAdmin, ['POST ' + groups], groupsPage),
    webOnlyPatTool('add_group_members', groupAdmin, ['POST ' + group + '/members'], groupsPage),
    webOnlyPatTool('remove_group_members', groupAdmin, ['DELETE ' + group + '/members'], groupsPage),
    webOnlyPatTool('add_group_deputy', groupAdmin, ['POST ' + group + '/deputies'], groupsPage),
    webOnlyPatTool('remove_group_deputy', groupAdmin, ['DELETE ' + group + '/deputies/:id'], groupsPage),
    webOnlyPatTool('rename_group', groupAdmin, ['PATCH ' + group + '/name'], groupsPage),
    webOnlyPatTool('update_group_settings', groupAdmin, ['PATCH ' + group + '/settings'], groupsPage),
    webOnlyPatTool('transfer_group_ownership', groupAdmin, ['POST ' + group + '/transfer'], groupsPage),
    webOnlyPatTool('set_group_invite_link_enabled', groupAdmin, ['POST ' + group + '/link/enable', 'POST ' + group + '/link/disable'], groupsPage),
    webOnlyPatTool('review_pending_group_members', groupAdmin, ['POST ' + group + '/pending/review'], groupsPage),
    webOnlyPatTool('block_group_member', groupAdmin, ['POST ' + group + '/block'], groupsPage),
    webOnlyPatTool('unblock_group_member', groupAdmin, ['DELETE ' + group + '/block/:id'], groupsPage),
    webOnlyPatTool('join_zalo_group', groupAdmin, ['POST ' + groups + '/join-link'], groupsPage),
    webOnlyPatTool('leave_zalo_group', groupAdmin, ['POST ' + group + '/leave'], groupsPage),
    webOnlyPatTool('disperse_zalo_group', groupAdmin, ['POST ' + group + '/disperse'], groupsPage),
    webOnlyPatTool('create_group_poll', groupAdmin, ['POST ' + polls], groupsPage),
    webOnlyPatTool('lock_group_poll', groupAdmin, ['POST ' + polls + '/:id/lock'], groupsPage),
    webOnlyPatTool('vote_group_poll', write, ['POST ' + polls + '/:id/vote'], groupsPage),
    webOnlyPatTool('share_zalo_group_poll', write, ['POST ' + polls + '/:id/share'], groupsPage),
  ] },
  { id: 'customer_lists_read', label: 'Đọc tệp khách hàng trong phạm vi được cấp', rollout: 'zalo', tools: [
    patTool('list_customer_lists', read, ['GET ' + lists], listAccess),
    patTool('get_customer_list', read, ['GET ' + list], listAccess),
    patTool('list_customer_list_entries', read, ['GET ' + entries], listAccess),
    patTool('get_customer_list_entry', read, ['GET ' + entry], listAccess),
  ] },
  { id: 'customer_lists_preview', label: 'Xem trước dữ liệu nhập tệp khách hàng', rollout: 'zalo', tools: [
    patTool('preview_customer_list_import', read, ['POST ' + lists + '/dry-run'], [...listAccess, ['customer_list', 'create']]),
  ] },
  { id: 'customer_lists_write', label: 'Sửa tệp và dòng khách hàng trong phạm vi được cấp', rollout: 'zalo', tools: [
    patTool('update_customer_list', write, ['PATCH ' + list], listEdit),
    patTool('unarchive_customer_list', write, ['POST ' + list + '/unarchive'], listEdit),
    webOnlyPatTool('import_customer_list', write, ['POST ' + lists], marketingPage),
    webOnlyPatTool('append_customer_list_entries', write, ['POST ' + entries], marketingPage),
    webOnlyPatTool('update_customer_list_entry', write, ['PATCH ' + entry], marketingPage),
    webOnlyPatTool('archive_customer_list', write, ['POST ' + list + '/archive'], marketingPage),
    webOnlyPatTool('delete_customer_list', write, ['DELETE ' + list], marketingPage),
    webOnlyPatTool('delete_customer_list_entry', write, ['DELETE ' + entry], marketingPage),
    webOnlyPatTool('rescan_zalo_customer_list', write, ['POST ' + list + '/rescan-zalo'], marketingPage),
    webOnlyPatTool('resolve_customer_list_duplicates', write, ['POST ' + entries + '/bulk'], marketingPage),
  ] },
  { id: 'customer_lists_nick_lookup', label: 'Tìm Zalo cho một dòng khách hàng bằng nick đã chọn', rollout: 'zalo', accountBound: true, tools: [
    patTool('find_zalo_for_customer_list_entry', write, ['POST ' + entry + '/find-zalo'], [...listEdit, ...nickAccess], selectedNicks),
  ] },
];
