# ogp-api-gas

A Google Apps Script web API that gets Open Graph (OGP) data, such as a page title or preview image. Several sites use this API, including the blog through blog-gas.

## API

```
GET {exec}?url=<取得したいURL>
```

This gets data for one URL. It returns JSON:

```json
{ "url": "...", "title": "...", "image": "...", "description": "..." }
```

If there is no Open Graph data for the URL, `title`, `image`, and `description` are empty strings.

### Get data for many URLs at once

```
POST {exec}
Content-Type: application/json

{ "urls": ["https://...", "https://..."] }
```

```json
{ "results": { "https://...": { "title": "...", "image": "...", "description": "..." } } }
```

One request returns data for up to 100 URLs. The result leaves out URLs without data. Calls between Apps Script projects take time, so use this form when you need many links, such as when converting a blog post.

- CacheService keeps successful results for 6 hours and failures for 10 minutes.
- The API fetches up to 20 URLs in parallel at a time and stops after a 40-second time limit. This prevents a slow site from holding up the caller.
- The API reads the page using the character encoding it declares. It checks the HTTP headers first, then the meta tags. This keeps Shift_JIS pages on Rakuten Ichiba from showing broken text.

## Fill the cache ahead of time

A timer runs `warmOgCache` every 6 hours. It finds standalone links in every document in the selected Drive folders and fetches them ahead of time. Most later requests can then use the cache.

### Set up the timer

1. Set `WARM_FOLDER_IDS` in Script Properties to a comma-separated list of Drive folder IDs, such as the blog's production and draft folders.
2. Run `setupWarmTrigger` once from the Apps Script editor. It replaces any existing trigger with the same name.

## Develop and deploy

- `npm test` runs Vitest with coverage.
- `npm run build` turns `src/Code.js` into `dist/Code.gs`.
- GitHub Actions (Node CI) deploys pushes to branches other than `main` to staging. A merge into `main` deploys to production.
- Required GitHub secrets: `CLASPRC_JSON`, `DEPLOYMENT_ID` (production), `STAGING_SCRIPT_ID`, and `STAGING_DEPLOYMENT_ID`.
