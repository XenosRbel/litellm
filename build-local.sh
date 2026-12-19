#!/usr/bin/env bash
# Локальный аналог Woodpecker CI-сборки LiteLLM.
#
# Использование:
#   ./build-local.sh                       # сборка под linux/amd64 (как на проде)
#   PLATFORM=linux/arm64 ./build-local.sh  # сборка под arm64
#   PUSH=true ./build-local.sh             # сборка + пуш в registry
#
# Переменные:
#   REGISTRY_HOST      — хост+порт регистра
#   IMAGE_OWNER        — namespace в registry
#   IMAGE_NAME         — имя образа
#   DOCKERFILE         — путь к Dockerfile
#   TARGET             — target-стадия (по умолчанию runtime)
#   PLATFORM           — целевая платформа (по умолчанию linux/amd64)
#   PUSH               — true/false (по умолчанию false)
#   REGISTRY_USERNAME  — нужен только при PUSH=true
#   REGISTRY_PASSWORD  — нужен только при PUSH=true

set -euo pipefail

# ---- Конфигурация по умолчанию -----------------------------------------
REGISTRY_HOST="${REGISTRY_HOST:-registry.xenos-rbel.synology.me:8443}"
IMAGE_OWNER="${IMAGE_OWNER:-xenosrbel}"
IMAGE_NAME="${IMAGE_NAME:-litellm}"
DOCKERFILE="${DOCKERFILE:-litellm/deploy/docker/Dockerfile}"
TARGET="${TARGET:-runtime}"
PLATFORM="${PLATFORM:-linux/amd64}"
PUSH="${PUSH:-false}"

# ---- Проверки ----------------------------------------------------------
if [ ! -f "$DOCKERFILE" ]; then
  echo "ERROR: Dockerfile not found: $DOCKERFILE" >&2
  exit 1
fi

if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "ERROR: not inside a git repository (нужен git rev-parse HEAD для тега)" >&2
  exit 1
fi

if ! command -v perl >/dev/null 2>&1; then
  echo "ERROR: perl not found (нужен для кроссплатформенного патча Dockerfile)" >&2
  exit 1
fi

# ---- Тег и адрес образа ------------------------------------------------
COMMIT_SHA="$(git rev-parse HEAD)"
IMAGE_OWNER_LC="$(echo "$IMAGE_OWNER" | tr '[:upper:]' '[:lower:]')"
IMAGE_NAME_LC="$(echo "$IMAGE_NAME"  | tr '[:upper:]' '[:lower:]')"
IMAGE="${REGISTRY_HOST}/${IMAGE_OWNER_LC}/${IMAGE_NAME_LC}"

echo ">>> Commit:     $COMMIT_SHA"
echo ">>> Image:      $IMAGE:$COMMIT_SHA (и :latest)"
echo ">>> Dockerfile: $DOCKERFILE (target=$TARGET)"
echo ">>> Platform:   $PLATFORM"
echo ">>> Push:       $PUSH"

if [ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ] && [ "$PLATFORM" = "linux/amd64" ]; then
  echo ">>> TIP: linux/amd64 на Apple Silicon собирается через эмуляцию и идёт очень медленно."
  echo ">>>      Для локальной проверки: PLATFORM=linux/arm64 ./build-local.sh"
fi

echo

# ---- Патч Dockerfile (как в CI) ----------------------------------------
DOCKERFILE_BACKUP="${DOCKERFILE}.local-backup"
cp -f "$DOCKERFILE" "$DOCKERFILE_BACKUP"
restore_dockerfile() {
  mv -f "$DOCKERFILE_BACKUP" "$DOCKERFILE" 2>/dev/null || true
}
trap restore_dockerfile EXIT

echo ">>> Patching Dockerfile (public Wolfi repo before apk add)..."
perl -i -pe 's|^RUN apk add|RUN echo "https://packages.wolfi.dev/os" >> /etc/apk/repositories \&\& apk add|' "$DOCKERFILE"

if ! grep -q "packages.wolfi.dev/os" "$DOCKERFILE"; then
  echo "WARN: патч ничего не изменил — возможно, формат Dockerfile изменился" >&2
fi

# ---- Сборка ------------------------------------------------------------
# --platform $PLATFORM — чтобы образ был совместим с продом (linux/amd64),
# а не с нативным ARM Mac'а. Docker Desktop поднимет QEMU-эмуляцию.
# --build-arg TARGETARCH — Dockerfile использует TARGETARCH (в builder-app-fips).
TARGETARCH="${PLATFORM#linux/}"
echo ">>> Building for $PLATFORM (TARGETARCH=$TARGETARCH)..."
docker build \
  --platform "$PLATFORM" \
  --target "$TARGET" \
  --build-arg LITELLM_RELEASE_TAG="$COMMIT_SHA" \
  -f "$DOCKERFILE" \
  -t "$IMAGE:$COMMIT_SHA" \
  -t "$IMAGE:latest" \
  .

echo ">>> Build OK: $IMAGE:$COMMIT_SHA"

# ---- Пуш (опционально) -------------------------------------------------
if [ "$PUSH" = "true" ]; then
  if [ -z "${REGISTRY_USERNAME:-}" ] || [ -z "${REGISTRY_PASSWORD:-}" ]; then
    echo "ERROR: PUSH=true требует REGISTRY_USERNAME и REGISTRY_PASSWORD в env" >&2
    exit 1
  fi

  echo ">>> Logging in to $REGISTRY_HOST..."
  echo "$REGISTRY_PASSWORD" | docker login "$REGISTRY_HOST" -u "$REGISTRY_USERNAME" --password-stdin

  echo ">>> Pushing $IMAGE:$COMMIT_SHA"
  docker push "$IMAGE:$COMMIT_SHA"

  echo ">>> Pushing $IMAGE:latest"
  docker push "$IMAGE:latest"

  echo ">>> Push OK"
fi

echo ">>> All done."
