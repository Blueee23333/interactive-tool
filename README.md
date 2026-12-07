# SparkBoard

An interactive live workshop and brainstorming app built on **Cloudflare Workers + Durable Objects** (WebSockets with hibernation and SQLite persistence).

## Features

- **PwC-inspired warm creative studio UI** with crisp inline SVG icons (no emojis).
- **Multiple rooms with custom room keys**: presenters can create rooms with any custom key (e.g. `SKILLS`) or generate one automatically.
- **Anonymous participation**: no login and no name field required — participants open `/` or scan the QR code to join `/r/<KEY>`.
- **Configurable questions & 4 question types**:
  - Free text (live idea cards, upvoting, spotlight, hide/delete)
  - Multiple choice poll (live bar chart)
  - Word cloud (dynamic sizing, click-to-hide moderation)
  - Rating scale (live distribution + average)
- **Private post-session Q&A form (2 questions)**: presenter opens it after presenting; responses go privately to the presenter's **Private Q&A** inbox and are never shown on the public stage or to other participants.
- **Project Mode**: clean fullscreen view for projectors that hides the sidebar and private Q&A inbox.
- **CSV Export**: download all session responses and private Q&A entries in one click.

## Default seeded room (`SKILLS`)

- **Main Question (Free Text)**: *What skills or workflows could we build to make our daily work easier?*
- **Private Post-Session Q&A**:
  1. *What topics or details would you like to learn more about regarding AI or AI Workspace?*
  2. *Do you have any additional comments, feedback, or suggestions for AI Workspace?*

## Run locally

```sh
npm install --legacy-peer-deps
echo "PRESENTER_PASSWORD=<your-password>" > .dev.vars
npm run dev
npm test -- --run
node scripts/e2e.mjs http://localhost:8787 <your-password>
```

## Deploy to Cloudflare

```sh
echo '{"PRESENTER_PASSWORD":"<your-password>"}' > /tmp/secrets.json
npx cf deploy --secrets-file /tmp/secrets.json
```
