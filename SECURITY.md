# Security & Privacy Policy

## Data sent to external model providers

Depending on the command you run, Design Intelligence sends inputs to your configured model provider (`GEMINI_API_KEY`, Vertex AI via `GOOGLE_GENAI_USE_VERTEXAI=true`, or an OpenAI-compatible endpoint via `OPENAI_BASE_URL` / `OPENAI_API_KEY`):

- **Offline-only commands (no external API calls):** `init`, `sync`, `status`, `audit` (without `--decisions`/`--critique`), `compare` (without `--decisions`/`--judge`), `export`, `import-votes`, and the local `review` UI when only casting blind votes.
- **Model-backed commands:** `seed` (uploads screenshots in `anchors/good/` and `anchors/avoid/`), `benchmark` / `optimize` / `tournament` (sends briefs, taste rules, selected anchor screenshots, and rendered candidate screenshots/video), `calibrate`, `sketch`, `harvest` (sends the filtered git diff, file, PR comments, image, or video you pass), and `learn` (sends votes and journal markdown).

### Protecting sensitive assets and code

- Add patterns for secrets, customer data, or internal-only files to `.design-intelligence/.diignore` (copied from `.diignore.example` on `di init`). Both `seed` and `harvest --diff` honor `.diignore`.
- Do not place screenshots containing real customer PII, credentials, or unreleased confidential screens in `anchors/` unless permitted by your organization's provider agreement.
- For enterprise data-governance guarantees, use Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=true`) or a self-hosted OpenAI-compatible endpoint (e.g., Ollama / vLLM).
- Keep your repository private if you commit proprietary `anchors/` screenshots or internal `journal/` notes.

## Local server and sandboxing

- `di review` binds strictly to `127.0.0.1` (loopback only) and never reads or returns API keys in any HTTP response or HTML template.
- All UI pages emit per-request CSP nonces, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cross-Origin-Resource-Policy: same-origin`.
- State-changing `POST` endpoints validate `Sec-Fetch-Site` and `Origin` headers to block cross-site requests.
- `/files/*` enforces strict path-traversal and `realpathSync` confinement within artifact directories.
- Model-generated candidate HTML is rendered inside `<iframe sandbox="allow-scripts allow-forms">` (no `allow-same-origin`) with a tight `default-src 'none'` CSP.
- Local candidate renders in Playwright abort outbound network requests (`blockNetwork: true`), allowing only `file://`, `data:`, and `blob:`.
- `di export` writes the de-blinding `key.json` **outside** the shareable `share/` folder so reviewers cannot inspect labels in DevTools.

## Reporting a vulnerability

If you discover a security vulnerability (such as path traversal, sandbox escape, blind-redaction bypass, or credential exposure), please open a private security advisory through the repository's **Security** tab on GitHub rather than posting exploit details publicly. Include reproduction steps, affected version/commit, and potential impact.
