# Evoque routine server

Evoque sends one AM or PM routine with the face photos, products and notes the user chooses. Express saves the entry immediately. A background worker sends its photos and routine to the OpenAI Responses API and records the observations, ingredients and recommendation alongside the original submission in SQLite.

## Run locally

Use Node.js 22.14 or newer. From this repository, run the following in a terminal.

```sh
npm ci
cp -n .env.example .env
chmod 600 .env
```

Set `OPENAI_API_KEY` in this backend's `.env`. The default model is `gpt-4.1-mini`. To change it, set `OPENAI_MODEL` to a model that supports image input and structured outputs.

```sh
npm run --silent pair
npm start
```

Keep the printed `evq_` token for this diary. Each invocation of `pair` creates a separate diary. Use the same token to reopen the same history. The server keeps a hash of the token.

In the Evoque app, open **AM / PM routine**, enter the server URL and paste the diary token. Choose a period, take a photo or select existing diary photos, and enter products in the order used. Tap **Submit for analysis**. **Recent routines** updates while a submission is queued or processing.

| Development client | Server URL |
| --- | --- |
| iOS Simulator on the same Mac | `http://127.0.0.1:4000` |
| Android Studio emulator | `http://10.0.2.2:4000` |
| Physical phone on the same trusted Wi-Fi | Set `HOST=0.0.0.0` in the server's `.env`, restart it, then enter `http://<computer-LAN-IP>:4000` on the phone. A Mac's `.local` hostname also works where supported. |

The default listener binds to loopback. HTTP on a LAN carries the diary token and photos in cleartext. Use HTTPS for a shared network or a release build. The mobile app stores its diary token in device-local app storage. The OpenAI key belongs exclusively on the server.

## What an entry contains

Each submission appends a record, including multiple entries for the same day and period. The worker assesses that entry's photos together. The summary describes visible acne-like spots and their location, states when none are apparent in the visible areas, or explains why the photos are inconclusive. Each report lists ingredients by product and recommends staying consistent or changing one cosmetic step when supported. The recommendation includes a tip for taking the next photo. Ingredients copied from a supplied label are marked **from your label**. Product-name estimates are marked **possible**. The model can ask for clearer evidence when it cannot support a recommendation.

SQLite is in `data/evoque.sqlite`. Local photo copies are orientation-corrected JPEGs up to 1600 pixels on their longest edge, with metadata removed. They live in `data/photos/`. Set `DATA_DIR` to choose another location and use it for both `pair` and `start`. For a consistent local backup, stop the server and copy the entire data directory.

Accepted jobs survive restarts. A worker claims each job for two minutes and retries transient failures up to three total attempts. The app can repeat a submission with the same request ID after losing a response. A retry returns the existing entry and avoids scheduling another job. If the process stops after OpenAI receives a request and before SQLite records the result, recovery can make another provider request.

## API

All diary endpoints require `Authorization: Bearer <diary-token>`.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/healthz` | Listener health, public |
| POST | `/api/routines` | Entry with job status. HTTP 202 for a new entry, 200 for an identical replay, 409 for a request ID reused with different content. |
| GET | `/api/routines` | `{"entries": [...]}` containing the 50 most recent submissions to the paired diary |
| GET | `/api/routines/:id` | Entry details, current status, analysis or error |

Send POST requests as `multipart/form-data`.

| Field | Value |
| --- | --- |
| `period` | `AM` or `PM` |
| `capturedAt` | ISO timestamp with a time zone |
| `clientRequestId` | A stable ID per submission, 8–100 letters, digits, dots, underscores or hyphens |
| `products` | JSON array with up to 20 ordered objects, each with `name` and optional `ingredients` label text. Send `[]` for a routine with no products. |
| `photos` | Repeat this file field for 1–3 still JPEG, PNG or WebP images, each up to 8 MiB and 50 megapixels |
| `notes` | Optional text up to 2000 characters |

Run `npm test` for upload, diary isolation, SQLite recovery and analysis-contract tests. These use generated image fixtures and a simulated OpenAI transport.
