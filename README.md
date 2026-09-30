# ABS → Kindle auto-send

This container checks Audiobookshelf (ABS) for new ebooks. It sends each new ebook to your Kindle with the ABS "Send ebook to device" feature. The check runs one time at start, then every 15 minutes.

## Before you start

- ABS must have working email (SMTP) settings.
- The e-reader device must exist in ABS (Settings → Email).
- The sender address must be on Amazon's **Approved Personal Document E-mail List**.
- You need an ABS API token (Settings → Users → your user, or Settings → API Keys).

## Setup

1. Copy the example settings file:

   ```bash
   cp .env.example .env
   ```

2. Open `.env`. Set `ABS_API_TOKEN` and `DEVICE_NAME`. The device name must be exactly the same as in ABS.

3. Optional: if you used the old script, copy its `sent-books.json` into `./data/` now. The container imports it on first start.

4. Start the container:

   ```bash
   docker compose up -d --build
   ```

5. Look at the log:

   ```bash
   docker compose logs -f
   ```

## How it works

- **First start:** the container marks all current ebooks as "sent". It does **not** email them. This prevents it from sending your whole library.
- **After that:** each check gets the newest `CHECK_LIMIT` items from each book library. It sends each ebook that is not in the database.
- **Failed sends** are not saved. They retry at the next check.
- Checks never overlap. The next check starts `INTERVAL_MINUTES` after the previous one ends.
- `docker compose stop` stops the container cleanly. A send that is in progress can finish first.

## Settings (`.env`)

| Name | Default | Meaning |
|---|---|---|
| `ABS_URL` | `http://host.docker.internal:13378` | ABS address, as seen from the container |
| `ABS_API_TOKEN` | (required) | ABS API token |
| `DEVICE_NAME` | (required) | Exact e-reader device name in ABS |
| `LIBRARY_IDS` | empty (all book libraries) | Comma-separated library IDs |
| `CHECK_LIMIT` | `50` | Newest items to check per library |
| `INTERVAL_MINUTES` | `15` | Minutes between checks. `0` = one check, then exit (do not use with Docker Compose, because the container restarts) |
| `SEND_DELAY_MS` | `5000` | Wait time between two sends |
| `DB_PATH` | `/data/abs-auto-kindle.db` | SQLite file in the container |

## Data

The sent list is in `./data/abs-auto-kindle.db` (SQLite). No database server is needed.

- **Start again with a new baseline:** stop the container, delete `./data/abs-auto-kindle.db*` (and `sent-books.json`, if it is there), then start it again.
- **Send one book again:** remove its row, for example:

  ```bash
  sqlite3 data/abs-auto-kindle.db "DELETE FROM sent_books WHERE title = 'Book Title';"
  ```

## Development

The code is TypeScript: [`src/abs-auto-kindle.ts`](src/abs-auto-kindle.ts). Node 24 runs `.ts` files directly, so there is no build step. The container needs no npm packages.

TypeScript is used only to check the types. To check them:

```bash
npm install
npm run typecheck
```

To run the script without Docker (Node 24 or later):

```bash
ABS_URL=http://localhost:13378 ABS_API_TOKEN=... DEVICE_NAME="My Kindle" DB_PATH=./data/abs-auto-kindle.db npm start
```

Use only "erasable" TypeScript syntax (no `enum`, no `namespace`, no constructor parameter properties). Node cannot run other syntax without a build step. `tsconfig.json` sets `erasableSyntaxOnly`, so the type check finds these errors.

## Troubleshooting

- **`fetch failed (ECONNREFUSED)`:** the container cannot reach ABS. Make sure ABS runs on the host. Check that Windows Firewall allows port 13378.
- **`401`:** the API token is wrong.
- **`404`:** the device name is wrong, or the book has no **primary** ebook file.
- **`403`:** the ABS user has no access to the device or the library.
- The container does not check the Kindle itself. Books you sent by hand in ABS are not in its list.
- Amazon accepts EPUB and PDF by email, not MOBI.
