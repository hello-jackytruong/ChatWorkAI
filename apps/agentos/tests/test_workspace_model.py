import asyncio

import httpx
import pytest
from pilot import workspace_model


def test_each_inference_uses_current_workspace_key_and_pinned_agent_model():
    scope = {
        "workspace_id": "1",
        "user_id": "u",
        "agent_id": "2",
        "conversation_id": "3",
        "contact_inbox_id": "4",
    }
    keys = ["first-workspace-key", "rotated-workspace-key"]
    model_id = "gpt-4o-mini"

    def builder(request):
        import json

        assert (
            str(request.url) == "http://builder/api/internal/agentos/model-credential"
        )
        assert request.headers["Authorization"] == "Bearer service-secret"
        assert json.loads(request.content) == scope | {"model_id": model_id}
        return httpx.Response(200, json={"api_key": keys.pop(0)})

    seen = []

    def provider(request):
        seen.append(request.headers["Authorization"])
        return httpx.Response(
            200,
            json={
                "id": "test",
                "choices": [],
                "created": 1,
                "model": model_id,
                "object": "chat.completion",
            },
        )

    async def run():
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(builder)) as private,
            httpx.AsyncClient(transport=httpx.MockTransport(provider)) as api,
        ):
            model = workspace_model(
                {"model_id": model_id, "scope": scope},
                builder_url="http://builder",
                secret="service-secret",
                private_client=private,
                provider_client=api,
            )
            for _ in range(2):
                await model.get_async_client().chat.completions.create(
                    model=model.id, messages=[]
                )
            assert seen == [
                "Bearer first-workspace-key",
                "Bearer rotated-workspace-key",
            ]

    asyncio.run(run())


def test_revoked_credential_does_not_fall_back_to_ambient_provider_key(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "unrelated-global-key")

    def forbidden(_):
        return httpx.Response(403, json={"error": "scope removed"})

    async def run():
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(forbidden)) as private,
            httpx.AsyncClient(
                transport=httpx.MockTransport(
                    lambda _: pytest.fail("provider must not be called")
                )
            ) as api,
        ):
            model = workspace_model(
                {"model_id": "gpt-4o-mini", "scope": {"workspace_id": "1"}},
                builder_url="http://builder",
                secret="service-secret",
                private_client=private,
                provider_client=api,
            )
            with pytest.raises(Exception, match="credential unavailable"):
                await model.get_async_client().chat.completions.create(
                    model=model.id, messages=[]
                )

    asyncio.run(run())
