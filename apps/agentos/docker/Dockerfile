FROM python:3.12-slim
COPY --from=ghcr.io/astral-sh/uv:0.12.5 /uv /usr/local/bin/uv
WORKDIR /srv/agentos
ENV UV_PROJECT_ENVIRONMENT=/opt/agentos PYTHONUNBUFFERED=1 AGNO_TELEMETRY=false PYTHONDONTWRITEBYTECODE=1
COPY apps/agentos/pyproject.toml apps/agentos/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project && uv cache clean
COPY apps/agentos/pilot.py apps/agentos/storage.py ./
USER 65532:65532
CMD ["/opt/agentos/bin/uvicorn", "pilot:from_environment", "--factory", "--host", "0.0.0.0", "--port", "7777", "--no-access-log"]
