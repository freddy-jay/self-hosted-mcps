ARG BASE_IMAGE=localhost/mcps-audit-runtime:20260905
FROM ${BASE_IMAGE}
COPY tests /tests
# Run the smoke test as the user the app containers run as.
USER mcp
CMD ["node", "/tests/container-smoke.js"]
