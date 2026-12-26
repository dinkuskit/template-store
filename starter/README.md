# DinkusKit store

An [EmDash](https://docs.emdashcms.com/) store with DinkusKit Commerce, Payments and Email built in. It is an ordinary
Astro project: the pages, styles and settings in this folder are yours to change.

## Start

You need Node 24 (`.nvmrc` names the tested release) and pnpm 11.

```bash
pnpm install
pnpm exec emdash secrets generate --write .env   # only if there is no .env yet
pnpm dev
```

`.env` then holds `EMDASH_ENCRYPTION_KEY`, which opens your saved payment keys and logins. Keep a backup, never commit it
and never replace it on a store that has saved settings.

Open the `localhost` address Astro prints for the shop and `/_emdash/admin` for the admin. Browsers refuse to make
the first admin passkey on `127.0.0.1`. The store lives in `.artifacts/dev` and stays there between runs; only
`pnpm dev:reset` deletes it.

To look around with products already in the shop, run a demo store instead:

```bash
pnpm dev:reset   # only for a new one: deletes .artifacts/dev
pnpm dev:fresh
```

Open `/_emdash/admin` once and the shop fills.

## Add a product

In the admin, open **Products**, add a name, and **Save draft** first: SKU and **Regular** price appear in the Dinkus
Commerce panel only after that save. Then set the Regular price and publish the product page. A new page starts as a
draft and stays off the Shop until you publish it. A lower **Sale** price shows a discount. Without a Regular price the
product stays in the admin and off the Shop, and an empty Shop says so. Its page is `/products/<slug>`.

## Put the store live

```bash
pnpm run deploy
```

Write `run`: plain `pnpm deploy` is another pnpm command. This puts the store on your own Cloudflare account (Workers
Paid), saves what it creates in `wrangler.jsonc`, which you commit, and shows you, only in your terminal, a one-time link
that makes the first admin account. `pnpm run deploy --dry-run` only says what it would do. See
[deployment](docs/DEPLOY.md).

Shoppers pay with your own Stripe or Authorize.net account: paste its keys on **Store > Payment settings**. Checkout
stays closed until they are saved; `/_emdash/api/dinkus/health` says why. No order, payment or refund goes through a
`dinkuskit.com` address ([self-hosting](docs/self-hosting.md)).

Once the store is live, Cloudflare keeps the pages that are the same for every shopper for up to two minutes. A new price
or a published page clears them. The cart, checkout and anyone signed in always get a page of their own.

## Make it look like yours

Put your colours and fonts in `src/styles/theme.css`. It loads after `src/styles/tokens.css`, which has every design
token and three palettes (`aizome`, `forest` and `cobalt`), so your values win without `!important`. The header, footer
and browser tab use the name in EmDash's Site Settings.

Pages are in `src/pages`, and the parts they share in `src/features`.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm dev` | Runs the store on this computer |
| `pnpm dev:fresh` | Runs it as a demo store, with products, on `localhost` |
| `pnpm dev:reset` | Deletes this computer's store in `.artifacts/dev` |
| `pnpm typecheck` | Checks the code |
| `pnpm test` | Starts a store of its own and shops in it: home, product, cart |
| `pnpm build` | Builds the store |
| `pnpm preview` | Serves the built store, reading `.env` when it is there. Set `EMDASH_SITE_URL` for a non-local address; a local preview uses `http://localhost` when that setting is empty |
| `pnpm run deploy` | Puts it live |
| `pnpm search:upgrade --database=<file>` | Reruns the storefront's database upgrades on a local store. A running store does this itself |
| `pnpm run build:registry` | Builds for a Worker whose resources you made yourself ([when you need it](docs/registry-git-build.md)) |

`.env` may hold `EMDASH_ENCRYPTION_KEY`, `DINKUS_STOREFRONT_PROFILE`, `EMDASH_SITE_URL` and `DINKUS_EMAIL_FROM`. A value
already set in the shell wins, and `pnpm run deploy` takes all but the key from `wrangler.jsonc`.

## Update Commerce, Payments or Email

They are exact npm versions in `package.json`. Change the version, run `pnpm install` and deploy again; don't use the
Registry button in the admin for a plugin that is built in. To work on one yourself, build it in its own checkout and
name it: `DINKUS_PAIRED_COMMERCE_DIR=../commerce pnpm dev` (`DINKUS_PAIRED_PAYMENTS_DIR` and `DINKUS_PAIRED_SHIP_DIR` do
the same for those).

MIT.
