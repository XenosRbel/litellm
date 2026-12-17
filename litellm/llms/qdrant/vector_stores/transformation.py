from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Any, Final, cast
from urllib.parse import quote

import httpx
from pydantic import ConfigDict, TypeAdapter

from litellm.litellm_core_utils.url_utils import join_api_base
from litellm.llms.base_llm.vector_store.transformation import (
    BaseQueryEmbeddingVectorStoreConfig,
    VectorStoreEmbeddingExecutor,
)
from litellm.llms.openai.common_utils import decoded_json_object
from litellm.secret_managers.main import get_secret_str
from litellm.types.llms.base import LiteLLMBaseModel
from litellm.types.router import GenericLiteLLMParams
from litellm.types.vector_stores import (
    VECTOR_STORE_OPENAI_PARAMS,
    BaseVectorStoreAuthCredentials,
    VectorStoreCreateOptionalRequestParams,
    VectorStoreCreateResponse,
    VectorStoreIndexEndpoints,
    VectorStoreResultContent,
    VectorStoreSearchOptionalRequestParams,
    VectorStoreSearchResponse,
    VectorStoreSearchResult,
)

if TYPE_CHECKING:
    from litellm.litellm_core_utils.litellm_logging import Logging as _LiteLLMLoggingObj

    LiteLLMLoggingObj = _LiteLLMLoggingObj
else:
    LiteLLMLoggingObj = Any  # noqa: TID251  # vector store logging object is an untyped legacy class

_DECODED_JSON: Final = TypeAdapter(object)
_DEFAULT_LIMIT: Final = 10
_DEFAULT_TEXT_FIELD: Final = "text"
_QDRANT_QUERY_FIELDS: Final = frozenset(
    {"score_threshold", "with_payload", "with_vectors", "params", "consistency", "shard_key"}
)


class _QdrantSearchParams(LiteLLMBaseModel):
    model_config = ConfigDict(frozen=True, extra="ignore")

    litellm_embedding_model: str | None = None
    litellm_embedding_config: Mapping[str, object] | None = None
    qdrant_vector_name: str | None = None
    qdrant_text_field: str | None = None

    @property
    def text_field(self) -> str:
        return self.qdrant_text_field or _DEFAULT_TEXT_FIELD


def _decoded(value: object) -> Mapping[str, object]:
    return decoded_json_object(_DECODED_JSON.validate_python(value))


def _text_field_from_logging(litellm_logging_obj: LiteLLMLoggingObj) -> str:
    raw = litellm_logging_obj.model_call_details.get("litellm_params")
    if not isinstance(raw, Mapping):
        return _DEFAULT_TEXT_FIELD
    return _QdrantSearchParams.model_validate(dict(raw)).text_field


def _search_query_from_logging(litellm_logging_obj: LiteLLMLoggingObj) -> str:
    optional_params = litellm_logging_obj.model_call_details.get("optional_params")
    if not isinstance(optional_params, Mapping):
        return ""
    query = optional_params.get("query")
    if isinstance(query, str):
        return query
    if isinstance(query, list):
        return " ".join(item for item in query if isinstance(item, str))
    return ""


class QdrantVectorStoreConfig(BaseQueryEmbeddingVectorStoreConfig):
    def validate_environment(
        self, headers: dict[str, object], litellm_params: GenericLiteLLMParams | None
    ) -> dict[str, object]:
        api_key: str | None = None
        if litellm_params is not None:
            api_key = litellm_params.api_key or get_secret_str("QDRANT_API_KEY")
        else:
            api_key = get_secret_str("QDRANT_API_KEY")
        if api_key:
            headers["api-key"] = api_key
        return headers

    def get_auth_credentials(self, litellm_params: Mapping[str, object]) -> BaseVectorStoreAuthCredentials:
        api_key = litellm_params.get("api_key") or get_secret_str("QDRANT_API_KEY")
        headers: dict[str, object] = {"api-key": api_key} if api_key else {}
        return {"headers": headers}

    def get_vector_store_endpoints_by_type(self) -> VectorStoreIndexEndpoints:
        return {
            "read": [
                ("POST", "/collections/{collection_name}/points/query"),
                ("POST", "/collections/{collection_name}/points/search"),
            ],
            "write": [],
        }

    def get_supported_openai_params(self, model: str) -> list[VECTOR_STORE_OPENAI_PARAMS]:
        return ["filters", "max_num_results"]

    def get_complete_url(self, api_base: str | None, litellm_params: Mapping[str, object]) -> str:
        resolved = api_base or get_secret_str("QDRANT_URL") or get_secret_str("QDRANT_API_BASE")
        if not resolved:
            raise ValueError("Qdrant API base URL is required. Set QDRANT_URL or pass api_base in litellm_params.")
        return resolved.rstrip("/")

    def transform_search_vector_store_request(
        self,
        vector_store_id: str,
        query: str | Sequence[str],
        vector_store_search_optional_params: VectorStoreSearchOptionalRequestParams,
        api_base: str,
        litellm_logging_obj: LiteLLMLoggingObj,
        litellm_params: Mapping[str, object],
        extra_body: Mapping[str, object] | None = None,
        embedding_executor: VectorStoreEmbeddingExecutor | None = None,
    ) -> tuple[str, dict[str, object]]:
        query_text = self.query_text(query)
        query_vector = self.embed_query(query_text, litellm_params, embedding_executor)
        return self._search_request(
            vector_store_id,
            query_text,
            query_vector,
            vector_store_search_optional_params,
            api_base,
            litellm_logging_obj,
            litellm_params,
            extra_body,
        )

    async def atransform_search_vector_store_request(
        self,
        vector_store_id: str,
        query: str | Sequence[str],
        vector_store_search_optional_params: VectorStoreSearchOptionalRequestParams,
        api_base: str,
        litellm_logging_obj: LiteLLMLoggingObj,
        litellm_params: Mapping[str, object],
        extra_body: Mapping[str, object] | None = None,
        embedding_executor: VectorStoreEmbeddingExecutor | None = None,
    ) -> tuple[str, dict[str, object]]:
        query_text = self.query_text(query)
        query_vector = await self.aembed_query(query_text, litellm_params, embedding_executor)
        return self._search_request(
            vector_store_id,
            query_text,
            query_vector,
            vector_store_search_optional_params,
            api_base,
            litellm_logging_obj,
            litellm_params,
            extra_body,
        )

    @staticmethod
    def _search_request(
        vector_store_id: str,
        query_text: str,
        query_vector: Sequence[float],
        optional_params: VectorStoreSearchOptionalRequestParams,
        api_base: str,
        litellm_logging_obj: LiteLLMLoggingObj,
        litellm_params: Mapping[str, object],
        extra_body: Mapping[str, object] | None,
    ) -> tuple[str, dict[str, object]]:
        params = _QdrantSearchParams.model_validate(dict(litellm_params))
        body: dict[str, object] = {
            "query": list(query_vector),
            "limit": optional_params.get("max_num_results") or _DEFAULT_LIMIT,
            "with_payload": True,
            "with_vectors": False,
        }
        if params.qdrant_vector_name:
            body["using"] = params.qdrant_vector_name
        if optional_params.get("filters") is not None:
            body["filter"] = optional_params["filters"]
        if extra_body is not None:
            for key in _QDRANT_QUERY_FIELDS:
                if key in extra_body:
                    body[key] = extra_body[key]

        litellm_logging_obj.model_call_details["input"] = query_text
        litellm_logging_obj.model_call_details["embedding_model"] = litellm_params.get("litellm_embedding_model")
        return join_api_base(api_base, f"collections/{quote(vector_store_id, safe='')}/points/query"), body

    def transform_search_vector_store_response(
        self, response: httpx.Response, litellm_logging_obj: LiteLLMLoggingObj
    ) -> VectorStoreSearchResponse:
        try:
            outer = _decoded(response.json())
            result = outer.get("result")
            points: Final = result.get("points") if isinstance(result, Mapping) else None
            text_field = _text_field_from_logging(litellm_logging_obj)
            search_results: list[VectorStoreSearchResult] = []
            if isinstance(points, list):
                for raw_point in points:
                    if not isinstance(raw_point, Mapping):
                        continue
                    point = cast(Mapping[str, object], raw_point)
                    payload_value = point.get("payload")
                    payload = _decoded(payload_value) if isinstance(payload_value, Mapping) else {}
                    text = payload.get(text_field, "")
                    text_content = text if isinstance(text, str) else str(text)
                    attributes = {key: value for key, value in payload.items() if key != text_field}
                    score_value = point.get("score", 0.0)
                    score = float(score_value) if isinstance(score_value, (int, float)) else 0.0
                    search_results.append(
                        VectorStoreSearchResult(
                            score=score,
                            content=[VectorStoreResultContent(text=text_content, type="text")],
                            file_id=None,
                            filename=None,
                            attributes=attributes,
                        )
                    )
            return VectorStoreSearchResponse(
                object="vector_store.search_results.page",
                search_query=_search_query_from_logging(litellm_logging_obj),
                data=search_results,
            )
        except Exception as e:
            raise self.get_error_class(
                error_message=str(e),
                status_code=response.status_code,
                headers=response.headers,
            )

    def transform_create_vector_store_request(
        self,
        vector_store_create_optional_params: VectorStoreCreateOptionalRequestParams,
        api_base: str,
    ) -> tuple[str, dict[str, object]]:
        raise NotImplementedError

    def transform_create_vector_store_response(self, response: httpx.Response) -> VectorStoreCreateResponse:
        raise NotImplementedError
