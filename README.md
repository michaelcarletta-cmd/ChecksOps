# ChecksOps

Claim check workflow for public adjusting firms: check intake, endorsements, deposits and loss drafts.
The app runs on AWS.

## Run it locally

You need [Bun](https://bun.sh) and Node.js.

```sh
bun install --frozen-lockfile
cp .env.aws.example .env.aws   # public staging settings, no secrets
bun run dev:aws                # http://localhost:8080
```

## Test and build

```sh
npm ci --prefix aws/functions/api
bun run test:aws-api
bun run build:aws
```

## Deploy

Never deploy by hand. Read [`AGENTS.md`](AGENTS.md) and [`ops/production-spa-deploy.md`](ops/production-spa-deploy.md).

## Built with

Vite, TypeScript, React, shadcn-ui, Tailwind CSS, and AWS.
