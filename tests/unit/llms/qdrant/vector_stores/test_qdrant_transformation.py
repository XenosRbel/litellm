import json
from typing import Any

import httpx
import pytest
import respx

from litellm.llms.qdrant.vector_stores.transformation import QdrantVectorStoreConfig
from litellm.types.router import GenericLiteLLMParams
from litellm.types.utils import EmbeddingResponse, LlmProviders
from litellm.utils import ProviderConfigManager
from litellm.vector_stores import search as vector_store_search

EMBEDDING_VECTOR = [0.25, -0.5, 0.75]
EMBEDDING_URL = "https://api.openai.com/v1/embeddings"
SEARCH_URL = "https://qdrant.example/collections/docs/points/query"
SEARCH_KWARGS: dict[str, Any] = {
    "query": "quarterly report",
    "vector_store_id": "docs",
    "custom_llm_provider": "qdrant",
    "api_base": "https://qdrant.example",
    "api_key": "mock_qdrant_api_key",
    "litellm_embedding_model": "openai/text-embedding-3-small",
    "litellm_embedding_config": {"api_key": "mock_openai_api_key"},
    "qdrant_text_field": "body",
    "qdrant_vector_name": "dense",
}
QDRANT_RESPONSE = {
    "result": {
        "points": [
            {"id": 1, "score": 0.91, "payload": {"body": "first document", "title": "Report"}},
            {"id": 2, "score": 0.7, "payload": {"body": "second document", "source": "web"}},
        ]
    },
    "status": "ok",
    "time": 0.01,
}


def _mock_embedding(respx_mock: respx.MockRouter) -> respx.Route:
    return respx_mock.post(EMBEDDING_URL).mock(
        return_value=httpx.Response(
            200,
            json={
                "object": "list",
                "data": [{"object": "embedding", "index": 0, "embedding": EMBEDDING_VECTOR}],
                "model": "text-embedding-3-small",
                "usage": {"prompt_tokens": 2, "total_tokens": 2},
            },
        )
    )


def _mock_search(respx_mock: respx.MockRouter) -> respx.Route:
    return respx_mock.post(SEARCH_URL).mock(return_value=httpx.Response(200, json=QDRANT_RESPONSE))


def _body(route: respx.Route) -> dict[str, Any]:
    return json.loads(route.calls.last.request.read())


def test_provider_config_manager_returns_qdrant_config():
    config = ProviderConfigManager.get_provider_vector_stores_config(provider=LlmProviders.QDRANT)

    assert isinstance(config, QdrantVectorStoreConfig)


def test_validate_environment_uses_qdrant_api_key_header():
    config = QdrantVectorStoreConfig()

    headers = config.validate_environment({}, GenericLiteLLMParams(api_key="mock_qdrant_api_key"))

    assert headers == {"api-key": "mock_qdrant_api_key"}


def test_validate_environment_accepts_an_unauthenticated_qdrant():
    config = QdrantVectorStoreConfig()

    assert config.validate_environment({}, GenericLiteLLMParams()) == {}


def test_get_complete_url_falls_back_to_qdrant_url(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("QDRANT_URL", "https://env-qdrant.example/")
    config = QdrantVectorStoreConfig()

    assert config.get_complete_url(None, {}) == "https://env-qdrant.example"


def test_search_sends_query_vector_to_qdrant_and_maps_payload_to_results(respx_mock: respx.MockRouter):
    embedding_route = _mock_embedding(respx_mock)
    search_route = _mock_search(respx_mock)

    response = vector_store_search(**SEARCH_KWARGS)

    assert embedding_route.call_count == 1
    assert search_route.call_count == 1
    assert search_route.calls.last.request.headers["api-key"] == "mock_qdrant_api_key"
    assert _body(search_route) == {
        "query": EMBEDDING_VECTOR,
        "limit": 10,
        "with_payload": True,
        "with_vectors": False,
        "using": "dense",
    }
    assert response["object"] == "vector_store.search_results.page"
    assert response["search_query"] == "quarterly report"
    assert response["data"] == [
        {
            "score": 0.91,
            "content": [{"text": "first document", "type": "text"}],
            "file_id": None,
            "filename": None,
            "attributes": {"title": "Report"},
        },
        {
            "score": 0.7,
            "content": [{"text": "second document", "type": "text"}],
            "file_id": None,
            "filename": None,
            "attributes": {"source": "web"},
        },
    ]


def test_search_forwards_max_results_filters_and_native_query_fields(respx_mock: respx.MockRouter):
    _mock_embedding(respx_mock)
    search_route = _mock_search(respx_mock)

    vector_store_search(
        **SEARCH_KWARGS,
        max_num_results=3,
        filters={"must": [{"key": "title", "match": {"value": "Report"}}]},
        extra_body={"score_threshold": 0.5, "with_payload": False},
    )

    assert _body(search_route) == {
        "query": EMBEDDING_VECTOR,
        "limit": 3,
        "with_payload": False,
        "with_vectors": False,
        "using": "dense",
        "filter": {"must": [{"key": "title", "match": {"value": "Report"}}]},
        "score_threshold": 0.5,
    }


def test_search_uses_default_text_field_when_none_is_configured(respx_mock: respx.MockRouter):
    _mock_embedding(respx_mock)
    search_route = _mock_search(respx_mock)
    kwargs = {
        key: value for key, value in SEARCH_KWARGS.items() if key not in ("qdrant_text_field", "qdrant_vector_name")
    }

    response = vector_store_search(**kwargs)

    assert "using" not in _body(search_route)
    assert response["data"][0]["content"][0]["text"] == ""


def test_embedding_response_is_mocked_without_network(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("OPENAI_API_KEY", "mock_openai_api_key")
    config = QdrantVectorStoreConfig()
    executor = _RecordingEmbeddingExecutor(
        EmbeddingResponse(data=[{"embedding": EMBEDDING_VECTOR, "index": 0, "object": "embedding"}])
    )

    url, body = config.transform_search_vector_store_request(
        vector_store_id="docs",
        query="quarterly report",
        vector_store_search_optional_params={},
        api_base="https://qdrant.example",
        litellm_logging_obj=_LoggingStub(),
        litellm_params={"litellm_embedding_model": "openai/text-embedding-3-small"},
        embedding_executor=executor,
    )

    assert url == SEARCH_URL
    assert body["query"] == EMBEDDING_VECTOR
    assert executor.calls == [("openai/text-embedding-3-small", "quarterly report")]


class _RecordingEmbeddingExecutor:
    def __init__(self, response: EmbeddingResponse):
        self.response = response
        self.calls: list[tuple[str, str]] = []

    def embed(self, model: str, query: str, configuration: dict[str, Any]) -> EmbeddingResponse:
        self.calls.append((model, query))
        return self.response

    async def aembed(self, model: str, query: str, configuration: dict[str, Any]) -> EmbeddingResponse:
        self.calls.append((model, query))
        return self.response


class _LoggingStub:
    def __init__(self):
        self.model_call_details: dict[str, Any] = {}
