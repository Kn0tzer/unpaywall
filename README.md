# Unpaywall

Find a legitimate open-access copy of a research paper by title. Type a title. Get verified PDF links. If no free copy verifies, the page still shows every link it found, labelled unverified, plus the corresponding author’s contact details from public metadata and an example email asking for a copy.

![Search in progress](screenshots/main-progress.png)

![Results with verified PDF links](screenshots/results.png)

![Email fallback with example email and unverified links](screenshots/email-example.png)

## How it works

- The paper is identified across Crossref, OpenAlex, Semantic Scholar, and CORE title indexes, scored symmetrically so a long title that merely contains your short title cannot win by containment.
- Candidate copies come from those indexes plus Europe PMC, arXiv, OpenAIRE, Unpaywall, DOAJ, and Fatcat/Internet Archive Scholar. A ResearchGate search link for the exact title is included too, because it often surfaces an author-uploaded full text that no index exposes as a direct link. BASE joins in when its API key is configured.
- Every PDF link is verified by fetching its first bytes and checking for the PDF signature. Nothing is labelled a PDF until the bytes check out, and a further content check drops PDFs whose text never mentions the paper (blank forms and other papers’ files turn up attached to real records). Links that cannot be verified stay visible and labelled unverified — except proven-dead ones (404/410 responses, and 400 machine-only links), which are dropped instead of shown.
- Links behind bot walls get one more try through an optional server-side Cloudflare solver (FlareSolverr), after which the PDF bytes are verified again.
- Closed papers fall back to author contacts from Crossref, ORCID, and Europe PMC metadata, plus addresses parsed from readable copies. Addresses a source publishes as metadata are shown as verified; guessed or parsed ones are labelled unverified and never appear as the confirmed address in the example email. The UI always offers a search link as a backstop.

## Run it

```
cd server
npm install
# optional: copy .env.example to .env and fill in keys you have
npm start
```

Open http://localhost:3000 and search a title.

## Configuration

All optional, set in the environment or `server/.env`:

- `PORT` (default 3000)
- `UNPAYWALL_EMAIL` contact address for upstream API polite pools. Use a real monitored inbox.
- `SEMANTIC_SCHOLAR_API_KEY`, `CORE_API_KEY`, `BASE_API_KEY` raise upstream rate limits
- `FLARESOLVERR_URL` base URL of a FlareSolverr instance, if you run one on the same docker network

## Layout

- `index.html`, `script.js`, `style.css`, `fonts/` — static frontend, no build step
- `server/server.js` — minimal Express wiring
- `server/unpaywall.js` — the finder: title matching, candidate gathering, verification, rescue, and author contact assembly
