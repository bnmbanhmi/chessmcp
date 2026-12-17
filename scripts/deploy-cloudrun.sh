#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="${1:-${GOOGLE_CLOUD_PROJECT:-}}"
REGION="${2:-asia-southeast1}"
SERVICE_NAME="${3:-knightsync-chess-mcp}"

if [ -z "${PROJECT_ID}" ]; then
  echo "Usage: ./scripts/deploy-cloudrun.sh <GCP_PROJECT_ID> [REGION=asia-southeast1] [SERVICE_NAME=knightsync-chess-mcp]"
  exit 1
fi

echo "=== Deploying ${SERVICE_NAME} to Google Cloud Run ==="
echo "Project: ${PROJECT_ID} | Region: ${REGION}"

# Single-instance stateful config with session affinity so WebSockets, SQLite state,
# and Stockfish UCI process stay warm and synchronized across Gemini Web & Browser views.
gcloud run deploy "${SERVICE_NAME}" \
  --source . \
  --project "${PROJECT_ID}" \
  --region "${REGION}" \
  --platform managed \
  --allow-unauthenticated \
  --port 8080 \
  --cpu 2 \
  --memory 1Gi \
  --min-instances 1 \
  --max-instances 1 \
  --session-affinity \
  --timeout 3600 \
  --set-env-vars "NODE_ENV=production,STOCKFISH_PATH=/usr/games/stockfish"

SERVICE_URL="$(gcloud run services describe "${SERVICE_NAME}" --project "${PROJECT_ID}" --region "${REGION}" --format 'value(status.url)')"

echo ""
echo "=== Cloud Run Deployment Ready ==="
echo "Live Chessboard Web UI:    ${SERVICE_URL}"
echo "MCP App Inline Board:      ${SERVICE_URL}/board"
echo "Health Check:              ${SERVICE_URL}/health"
echo ""
echo ">>> Paste this URL into Gemini Web (Settings -> Connected Apps -> Custom Connections):"
echo "    ${SERVICE_URL}/mcp"
echo ""
echo ">>> Or connect Claude Code:"
echo "    claude mcp add --transport http knightsync-chess ${SERVICE_URL}/mcp"
