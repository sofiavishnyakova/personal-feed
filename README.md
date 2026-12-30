# sofia's catching up

This desktop reading digest opens as a draggable flower with today’s reads and highlights. Expand it for the collage, daily history, liked articles, and folders.

## Try it locally

Install Node.js 22.12 or later, then run:

```sh
npm ci
npm run build
npm run electron
```

For a browser preview, run `npm start` and open [http://127.0.0.1:3456](http://127.0.0.1:3456). For development, `npm run dev` serves the browser preview with hot reload; `npm run electron -- --dev` runs the desktop version with Vite.

## Add your own reads

Sample reads are ready to browse without credentials. To import live content, create a `.env` file in the project root and add:

- `ANTHROPIC_API_KEY`: Claude Haiku generates a short summary for each imported item. The text of newsletters and posts you import is sent to Anthropic for summarization.
- `MONID_API_KEY`: `POST /api/pull` searches for recent AI and startup posts on X and Reddit. Repeated pulls skip articles already in your digest.

**Add newsletter** accepts pasted text, a public article URL, or an `.eml`, `.txt`, or `.html` file. If a site blocks automated reading or is behind a paywall, paste the text instead. Repeat imports open the existing card instead of creating a duplicate.

**Refresh today’s reads** builds the daily digest from Hacker News and tracked publications, plus high-engagement long reads on X if a Monid key is configured. With no Anthropic key, refresh ranks stories locally using recency and keywords from your rubric, uses source excerpts for summaries, and picks highlight sentences from the source text. Refresh still needs an internet connection to read those sources. If an Anthropic key is configured, Claude Haiku evaluates the stories instead. **Track publication** accepts a public archive or RSS/Atom feed. Archive picks without a verified recent publish date are marked **Not fresh**. Refresh is manual; repeated refreshes respect the day’s source and topic limits. Edit the evaluation rubric with `PUT /api/rubric` and a JSON body containing `evaluationRubric`.

Use the pencil or trash icon on a folder card to rename or delete it. Deleting a folder leaves its articles in your digest and any other folders.

The desktop reader saves changes in Electron’s local app data directory. The browser preview uses `data/store.local.json`; both start from the sample digest in `data/store.json`. Set `BLOOM_STORE` to an absolute path to use another local file.

Run `npm test` for the local API tests. They do not call external providers.
