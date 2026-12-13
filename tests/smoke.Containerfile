ARG BASE_IMAGE=localhost/mcps-base:ci
FROM ${BASE_IMAGE}
COPY tests /tests
# Run the smoke test as the user the app containers run as.
USER mcp
CMD ["node", "/tests/container-smoke.js"]
