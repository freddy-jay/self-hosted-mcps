ARG BASE_IMAGE=localhost/mcps-base:ci
FROM ${BASE_IMAGE}
COPY tests /tests
CMD ["node", "/tests/container-smoke.js"]
