# 💡 Brainstorm — Live idea wall

A Kahoot-style live brainstorming tool for the question:

> **What kind of skill can we build for our daily work?**

- **Participant link (`/`)**: no login. Enter a name (optional), pick a category, and submit as many ideas as you like. You can also like other people's ideas.
- **Presenter link (`/presenter`)**: password-protected big screen. Ideas appear live as cards. It shows a QR code for joining, an online count, and a category summary. Controls: spotlight, hide or delete an idea, pause submissions, export CSV, clear all, and fullscreen.

Built on **Cloudflare Workers + a Durable Object** (WebSockets with hibernation and SQLite storage), so updates are instant and ideas persist.

## Run locally

```sh
npm install --legacy-peer-deps
echo "PRESENTER_PASSWORD=<your-password>" > .dev.vars
npm run dev            # http://localhost:8787  and  http://localhost:8787/presenter
npm test -- --run      # unit tests
node scripts/e2e.mjs http://localhost:8787 <your-password>   # end-to-end realtime test
```

## Deploy

```sh
echo '{"PRESENTER_PASSWORD":"<your-password>"}' > /tmp/secrets.json
npx cf deploy --secrets-file /tmp/secrets.json
```

To change the presenter password later, redeploy with a new secrets file.

## Customize

- Question and categories: `QUESTION` and `CATEGORIES` in `src/index.ts`. The category colors live in both HTML pages.
- Pages: `src/pages/participant.html`, `src/pages/presenter.html`
