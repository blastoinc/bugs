# Repository guidance

- Read [spec/bugs.blastospec](spec/bugs.blastospec) before changing intake behavior. Update the contract and tests together with any changes to labels, form headings, routing, or payloads.
- Keep both the workflow and script gates in place. Test with fixtures and dummy credentials.
- Keep `blastospec-coverage` CI green. Run `python3 scripts/blastospec_coverage.py` and `node --test tests/*.test.mjs` with Node 22 before submitting changes.
- Never use em dashes in any file.
- This repository is public. Never disclose internal architecture, secrets, or private user data in files, logs, issues, or pull requests.
