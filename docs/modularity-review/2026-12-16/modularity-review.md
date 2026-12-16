# Modularity Review

**Scope**: the changes on branch `work/wizardly-wright-pw8sme` against `master`: the bridge secret path, OAuth sign-in through tsidp in the gateway (`src/mcps/runtime/gateway.js`, `src/mcps/runtime/oauth.js`), and its CLI wiring (`src/mcps/cli.py`, `src/mcps/oauth.py`, `src/mcps/probe.py`, `src/mcps/clients.py`, `src/mcps/runtime/base.Containerfile`).
**Date**: 2026-12-16

**Correction, same day**: this review says tsidp's `sub` is a number. It is not: tsidp sends `userid:<n>` (`tailcfg.UserID.String()`, tailscale.com v1.106.4). So no `sub:` allowlist entry could ever match. That failed closed, so it was not a hole. The first recommendation is now done: `tsidpIdentities` in `runtime/oauth.js` maps `userid:<n>` to `sub:<n>`, and `tests/fixtures/tsidp-id-token.json` pins it for both the Node and the Python tests.

## Executive Summary

`mcps` hosts MCP servers in Podman pods on a Tailscale tailnet. This branch adds an OAuth server to each pod's gateway, with tsidp as the identity provider. The structure is mostly healthy: the gateway and its OAuth module talk through a small in-process interface, and every link to MCP clients and to tsidp's protocol uses published standards (OIDC discovery, RFC 9728 metadata). Two integrations need attention. The more important one is that the code relies on how tsidp fills its identity claims, and that knowledge is spread over the Python CLI and the Node gateway. tsidp calls itself experimental, so a change there breaks sign-in, or worse, changes who gets in without any error. The second is that the configuration contract between the host CLI and the gateway image lives in parallel copies on both sides of a runtime and deployment boundary.

Assumptions used, in place of the plugin's interview questions: one developer owns all the code, so distance comes from runtime and deployment boundaries, not team boundaries. Hosting MCP servers with safe tailnet and public access is the [core subdomain](https://coupling.dev/posts/dimensions-of-coupling/volatility/) (where the project's value is). OAuth and OIDC are a generic subdomain (a problem solved elsewhere) with low functional volatility, but tsidp as the provider has high implementation volatility.

## Coupling Overview

| Integration | [Strength](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/) | [Distance](https://coupling.dev/posts/dimensions-of-coupling/distance/) | [Volatility](https://coupling.dev/posts/dimensions-of-coupling/volatility/) | [Balanced?](https://coupling.dev/posts/core-concepts/balance/) |
| --- | --- | --- | --- | --- |
| Gateway OAuth (`oauth.js`) + CLI (`oauth.py`) -> tsidp identity claims | [Functional](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/) | High: another vendor's system, deployed separately | High: tsidp is experimental | No |
| CLI (`cli.py`, `oauth.py`) -> gateway configuration (`gateway.js`, `oauth.js`, `base.Containerfile`) | [Functional](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/) | Medium-high: Python on the host vs Node in an image that is reused until its tag changes | Medium-high: this branch adds three variable families | No |
| Gateway OAuth -> tsidp OIDC protocol (discovery, token endpoint) | [Contract](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/) | High | High (implementation) | Yes |
| MCP clients (claude.ai, ChatGPT) -> gateway OAuth endpoints | [Contract](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/) | High | Medium: the MCP authorization spec is still changing | Yes |
| `gateway.js` -> `oauth.js` (`createOAuth`, `handle`, `authorize`, `config`) | [Model](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/) | Low: same process, same image | Medium | Yes |
| `probe.oauth_challenge` -> gateway 401 and resource metadata | [Contract](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/) | Medium | Low | Yes |
| `cli.py`, `clients.py` -> server metadata `auth` field | [Model](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/) | Low: same package | Medium | Yes |
| `oauth.py` callback URL -> `oauth.js` route -> tsidp client redirect URIs | [Functional](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/) | High: the tsidp client is set up by hand | Low | Yes (low volatility) |
| OpenAI tunnel -> bridge secret path | [Contract](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/) (full URL passed as a secret) | Medium | Low | Yes |

## Issue: tsidp's identity rules are spread over two runtimes

**Integration**: gateway OAuth (`src/mcps/runtime/oauth.js`) and CLI (`src/mcps/oauth.py`) -> tsidp
**Severity**: Critical

### Knowledge Leakage

The code depends on three tsidp behaviors that tsidp does not publish as a contract. That is [functional coupling](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/): both sides must change when tsidp's rules change. The knowledge is also implicit, held in comments and regular expressions rather than in a named interface:

- **The `email` claim is the Tailscale login and can be trusted without `email_verified`.** `oauth.js:499-500` accepts the email unless it is marked `false`. That is safe only for tsidp's current behavior.
- **The issuer is a `*.ts.net` origin.** The same regular expression is in `oauth.js:61` (`TSIDP_ISSUER`) and `oauth.py:24` (`_ISSUER`). It is the fence that makes the email trust safe.
- **`sub` is a number.** `oauth.py:26` accepts only `sub:[0-9]+` in the allowlist, while `oauth.js:498` builds `sub:${claims.sub}` from any string.

### Complexity Impact

To answer "who can sign in?", a reader must hold five things together: tsidp's claim semantics, the email rule in the gateway, the issuer fence in two languages, the CLI's allowlist grammar, and the per-request recheck in `stillAllowed`. That is at the 4 ± 1 limit of working memory. A change to one of them does not show which of the others it affects, which is how a change outcome becomes unpredictable ([complexity](https://coupling.dev/posts/core-concepts/complexity/)).

### Cascading Changes

- If tsidp starts sending `email_verified: false` for some logins, those users are refused. This fails closed, and someone notices.
- If tsidp lets a user choose the address in `email`, for example from a profile, the gateway admits whoever chooses an allowlisted address. No test or error shows it. This fails open.
- If tsidp switches `sub` to a non-numeric ID, the CLI rejects every `sub:` entry, while the gateway would still accept it.
- Each fix touches `oauth.js`, `oauth.py`, both test suites, the docs, and the base image tag, across the host/image [distance](https://coupling.dev/posts/dimensions-of-coupling/distance/). Servers run the old rule until each one is rebuilt.

### Recommended Improvement

Reduce strength by putting all tsidp-specific knowledge behind one explicit [contract](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/), in the form of an anti-corruption layer:

- In `oauth.js`, move the claim-to-identity mapping into one function, for example `tsidpIdentities(claims)`. Pin it with a test fixture taken from the ID token of a named tsidp version. Record that version in `docs/public-access.md` as the one tested.
- Let the gateway be the only owner of identity grammar. The CLI then checks only the shape (`user@domain` or `sub:<non-empty>`) and does not repeat tsidp's `sub` format.
- Keep the issuer fence in one place. The gateway already refuses a bad issuer at start, so the CLI check is only for earlier feedback. Either derive it from the same source (see the next issue) or add a parity test.
- Trade-off: this adds a small layer and a pinned fixture to update when tsidp changes. In return, a tsidp change becomes a one-file edit with a failing test, instead of a silent change in who can sign in.

## Issue: the CLI-to-gateway configuration contract is kept in parallel copies

**Integration**: CLI (`src/mcps/cli.py`, `src/mcps/oauth.py`) -> gateway image (`gateway.js`, `oauth.js`, `base.Containerfile`)
**Severity**: Significant

### Knowledge Leakage

The gateway's configuration is an environment-variable contract. Several of its rules are written twice, once on each side of the boundary between the host CLI and the image:

- **Variables the gateway owns:** `RESERVED_ENV` plus the `MCP_OAUTH_` prefix check (`cli.py:199-216`), and the strip expression `^MCP_(TOKEN|REQUIRE_TOKEN|ALLOW_CIDRS|SILENT|BRIDGE_PATH|AUTH|OAUTH_.*)$` (`gateway.js:45`).
- **The issuer pattern** (see the previous issue).
- **The OAuth state directory:** `STATE_DIR` in `oauth.py:18`, and `install -d ... /var/lib/mcps-oauth` in `base.Containerfile:24`.
- **The module file name:** `mcps-oauth.js` in `base.Containerfile:15`, `gateway.js:19` and `tests/gateway.test.js:27`.

Only the state directory has a test that ties the two copies together (`tests/test_oauth_cli.py`). The others agree today because they were edited together by hand.

### Complexity Impact

Adding a gateway setting needs edits in at least four places in two languages, plus a base-image tag and hash bump, and nothing points to the places that were missed. In this branch alone, `MCP_BRIDGE_PATH`, `MCP_AUTH` and `MCP_OAUTH_*` were added. `MCP_BRIDGE_PATH` was missing from `RESERVED_ENV` until the OAuth change added it.

### Cascading Changes

- A gateway variable missing from `RESERVED_ENV` lets a server's `-e` value collide with gateway configuration.
- A variable missing from the strip expression leaks gateway settings, such as the tsidp client ID, into the hosted MCP process.
- A renamed state path leaves the volume mounted where the gateway does not write, so registered clients and refresh tokens are lost on every restart. Nothing fails at build time.
- Because the image is reused until its tag changes ([lifecycle coupling](https://coupling.dev/posts/dimensions-of-coupling/distance/)), such a mismatch appears only on servers rebuilt after the change.

### Recommended Improvement

Two options, from cheapest to most thorough:

1. **Parity tests.** Add a Python test that reads `gateway.js` and checks its strip expression against `RESERVED_ENV`, and one that checks the issuer expression in both files. This leaves strength as it is but makes the shared knowledge explicit and checked, at almost no cost.
2. **One contract file.** Add `runtime/contract.json` (gateway variable names, the issuer pattern, the state directory). The Containerfile already bakes runtime files into the image, so `gateway.js`/`oauth.js` read it there, and `mcps` reads it as package data. This turns the duplicated functional knowledge into one [contract](https://coupling.dev/posts/dimensions-of-coupling/integration-strength/). The trade-off is one more file in the image hash, and both runtimes must load it.

Option 1 fits the current volatility. Move to option 2 if gateway settings keep growing at this branch's rate.

---

_This analysis was performed using the [Balanced Coupling](https://coupling.dev) model by [Vlad Khononov](https://vladikk.com)._
