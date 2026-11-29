from workspace_tools import make_workspace_tools


def advertised(groups):
    tools = make_workspace_tools(
        None,
        client=None,
        builder_url="",
        mcp_url="",
        secret="",
        scope={},
        turn_id="1",
        mcp_groups=groups,
    )
    return {tool.__name__ for tool in tools}


def test_empty_groups_advertise_no_workspace_tools():
    assert advertised([]) == set()


def test_group_selection_hides_cross_group_operations():
    names = advertised(["crm"])
    assert {"create_tag", "list_tags"} <= names
    assert (
        not {"count_contacts", "update_workspace_settings", "prepare_message"} & names
    )
    assert "count_contacts" in advertised(["read"])


def test_send_only_exposes_recipient_search_without_conversation_previews():
    names = advertised(["send"])
    assert "search_contacts" in names
    assert "list_recent_conversations" not in names


def test_send_only_generic_lookup_rejects_profile_filters_and_stale_discovery_names():
    import asyncio
    from workspace_tools import to_mcp_args

    available = make_workspace_tools(
        None,
        client=None,
        builder_url="",
        mcp_url="",
        secret="",
        scope={},
        turn_id="1",
        mcp_groups=["send"],
        mcp_operations=["contacts_list", "conversations_get", "contacts_get"],
    )
    dispatch = next(tool for tool in available if tool.__name__ == "call_tool")
    for name, args in [
        ("contacts_get", {"identifier": "id:1"}),
        ("contacts_list", {"keyword": "An", "include": ["customFields"]}),
        ("contacts_list", {"keyword": "  "}),
    ]:
        assert "error" in asyncio.run(dispatch(name, args))
    assert to_mcp_args("search_contacts", {"query": "An", "limit": 4}) == {
        "keyword": "An",
        "view": "recipients",
        "perPage": 4,
        "withCount": False,
    }
