# Contributing to Heimdall

Welcome to Heimdall! We appreciate your interest in contributing to the Pantheon ecosystem.

## How to Contribute
1. **Reporting Bugs:** Use the GitHub Issues tab to report bugs. Please include steps to reproduce and relevant logs.
2. **Suggesting Enhancements:** We welcome ideas! Open an issue describing your proposed enhancement and its use case.
3. **Pull Requests:** 
   - Fork the repository.
   - Create a feature branch (`git checkout -b feature/my-feature`).
   - Ensure you follow the project's coding conventions and add tests where appropriate.
   - Run `npm run build` and `npm test` before submitting.
   - Open a Pull Request and describe your changes clearly.

## Development Setup
- Requires Node.js >= 22.13.0.
- Copy `.env.example` to `.env`.
- Run `npm install` and `npm run dev`.

Please read `docs/vision.md` for a deeper dive into the project goals and where you can help out.

## Docs site

The site at https://mdostal.github.io/heimdall/ is built from `docs/` and `mkdocs.yml` by
`.github/workflows/docs.yml` on every push to `main`. The Process section is read from `.pHive/` at build
time by `docs/hooks/process.py`; to publish another design record, add it there and to the nav in
`mkdocs.yml`. Preview locally:

```bash
pip install -r docs/requirements.txt
mkdocs serve          # http://127.0.0.1:8000/heimdall/
mkdocs build --strict # what CI runs
```

For provider integrations, follow the [provider checklist](docs/adding-a-provider.md).
