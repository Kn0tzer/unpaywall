# Unpaywall

Find an open-access copy of a research paper. Type in the papers title and get verified PDF links pulled from public open-access databases.

If no free copy is found, a placeholder email is shown containing the author’s contact details asking for a copy.

~75% success rate on finding free copies of papers

<a href="https://kn0tzer.work.gd/unpaywall">
  <img src="/screenshots/main-progress.png" align="center" height="500">
</a>

<a href="https://kn0tzer.work.gd/unpaywall">
  <img src="/screenshots/results.png" align="center" height="500">
</a>

<a href="https://kn0tzer.work.gd/unpaywall">
  <img src="/screenshots/email-example.png" align="center" height="500">
</a>

## How it works

1. The paper is identified by scoring the title against Crossref, OpenAlex, Semantic Scholar, and CORE indexes
2. Databases are searched for free copies: Crossref, OpenAlex, Semantic Scholar, CORE, Europe PMC, arXiv, BASE (Free API key required), OpenAIRE, Unpaywall, DOAJ, ResearchGate, and Fatcat
3. Every link is verified by fetching the link and verifying it seems correct (Doesn't 404, contains the paper title, etc.)
4. Links that get 403's get retried through a Cloudflare solver (FlareSolverr)
5. Papers with no open-access copy search for the authors email using metadata from Crossref, ORCID, and Europe PMC, and PDF/DOI metadata.
6. If no author email is found, it guesses it from organization email patterns, and shows a search button which autofills the authors name and organization into Google for AI Overview to try finding their email (surprisingly works like 95% of the time)

## Run it

```
cd server
npm install
npm start
```
Then open http://localhost:3000

Optional configuration, set in the environment or `server/.env`:

- `PORT` (default 3000)
- `SEMANTIC_SCHOLAR_API_KEY`, `CORE_API_KEY`, `BASE_API_KEY` higher rate limits for some databases
- `FLARESOLVERR_URL` base URL of a FlareSolverr instance to bypass Cloudflare captchas
