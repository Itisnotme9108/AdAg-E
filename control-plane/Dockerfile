FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Create unprivileged runtime user
RUN groupadd --system yourvideo && useradd --system --gid yourvideo --create-home yourvideo

COPY pyproject.toml .
RUN pip install --no-cache-dir \
    fastapi uvicorn sqlalchemy alembic "psycopg[binary]" \
    redis pyjwt bcrypt cryptography pydantic-settings \
    opentelemetry-api "livekit-api>=2.0.0" httpx

COPY alembic.ini .
COPY alembic ./alembic
COPY app ./app

RUN chown -R yourvideo:yourvideo /app
USER yourvideo

EXPOSE 8000

HEALTHCHECK --interval=15s --timeout=5s --retries=5 \
    CMD python -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\", \"8000\")}/health', timeout=3)"

CMD ["sh", "-c", "alembic upgrade head && uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
