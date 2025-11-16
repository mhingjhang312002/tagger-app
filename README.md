# Shopify Product Tagger (Demo App)

An embedded Shopify Admin app that lets merchants:

- Filter products by:
  - **Keyword in title** (contains, case-insensitive)
  - **Product type** (exact match)
  - **Collection** (from a dropdown of existing collections)
- **Preview matches**: see total count + first 10 product titles
- **Apply tag**: bulk-add a tag to all matched products
- Get a clear summary:
  - Total matched
  - Updated
  - Already had the tag
  - Failed
  - Request ID (for logs)

This app is built as a **Shopify Remix app** using:

- Node.js + Remix (Shopify app template)
- Shopify Admin GraphQL API
- App Bridge (embedded in Admin)
- Polaris Web Components (`<s-page>`, `<s-section>`, `<s-text-field>`, etc.)

---

## Tech Stack

**Backend**

- Node.js (20+)
- Remix (via Shopify’s app template)
- Shopify Admin GraphQL API
- OAuth via `shopify.authenticate.admin`

**Frontend**

- React 18 (Remix)
- App Bridge
- Polaris Web Components (loaded from CDN)

**Shopify scopes**

The app requires:

```text
read_products, write_products
```

## What’s Implemented (Relative to the Task)

### ✅ Filters (can be combined)

- **Keyword in title** — contains search, case-insensitive  
- **Product type** — exact match via Shopify product search DSL  
- **Collection** — dropdown populated from real collections (includes **“All collections”** option)

---

### ✅ Preview matches

Uses the Shopify Admin API with pagination and shows:

- **Total count** of matched products  
- **First 10 product titles** in a simple table

---

### ✅ Apply tag

- Bulk-updates all matched products.
- **Idempotent**:
  - If a product already has the tag (case-insensitive), it’s skipped and counted as “already had tag”.
- Returns a clear summary:
  - `totalMatched`
  - `updated`
  - `alreadyHad`
  - `failed`
  - `requestId`

---

### ✅ Rate-limit handling

- Retries on **HTTP 429** with simple backoff.
- Uses the `x-shopify-shop-api-call-limit` header to slow down when close to the limit.

---

### ✅ Pagination

- Uses the GraphQL `products` connection with:
  - `pageInfo.hasNextPage`
  - `pageInfo.endCursor`
- Handles **1,000+ products** by paging with `first: 100`.

---

### ✅ Logging

Console logs key steps (prefixed with `[TAGGER]`):

- Loader (collections)
- Action inputs
- Pagination progress
- Per-run `requestId` and summary
- Failures per product where applicable


---

## Key Files

```txt
app/
  routes/
    app._index.jsx   # Main Product Tagger screen: loader, action, UI
  shopify.server.js  # Shopify auth helper (from Shopify template)
  root.jsx           # Root HTML, App Bridge + Polaris web components
shopify.app.toml     # Shopify app config (managed by Shopify CLI)
.env                 # Environment variables (not committed)
package.json
README.md
```


### `app/routes/app._index.jsx` (Core Logic)

This file contains the main behavior of the app.

---

### Loader

Authenticates the admin request:

```js
const { admin } = await shopify.authenticate.admin(request);
```

Fetches collections for the dropdown:
```js
query CollectionsForFilter {
  collections(first: 50, sortKey: TITLE) {
    nodes {
      id
      title
      handle
    }
  }
}

```
### Action

Handles both buttons via the `mode` field:

- `mode=preview`
- `mode=apply`

**Reads form fields:**

- `keyword` (string)
- `productType` (string)
- `collectionId` (GraphQL GID or sentinel `"__ALL__"`)
- `tag` (string)

**Behavior:**

- Builds a Shopify product query only from:
  - `productType`
  - `collection`
- Fetches all matching products (**paginated**).
- Filters them by keyword **locally** (title contains keyword, case-insensitive).

**For preview:**

Returns:

- `count`
- `sample` (first 10 products with `id` + `title`)

**For apply:**

- Calls `productUpdate` for products that **don’t yet have the tag**.
- Returns a **summary object** plus a `requestId`.

---

### Helpers

- `buildProductQuery({ productType, collectionGid })`
- `extractNumericId(gid)`  
  Converts `"gid://shopify/Collection/123"` → `"123"`
- `fetchAllProducts(admin, query)`  
  Handles pagination over the products connection.
- `filterByKeywordLocal(products, keyword)`  
  Local **“title contains keyword”** filter (case-insensitive).
- `applyTagToProducts(admin, products, tag)`  
  Applies tags in bulk, idempotent, returns summary.
- `safeGraphQL(...)` and `respectRateLimit(...)`  
  Wrap all Admin API calls with retry and rate-limit awareness.

---

### UI

The UI uses **Polaris Web Components**:

**Layout**

- `<s-page>`
- `<s-section>`
- `<s-stack>`

**Form**

- `<s-text-field>`
- `<s-select>`
- Native `<button>` for submit (`mode=preview` / `mode=apply`)

**Feedback**

- `<s-banner>` for status + error messages

## Environment Variables

This app uses the standard Shopify Remix environment variables.  
When running it yourself, you’ll need to provide values for:

```env
SHOPIFY_API_KEY=your_app_client_id
SHOPIFY_API_SECRET=your_app_client_secret
SHOPIFY_SCOPES=read_products,write_products
SHOPIFY_APP_URL=https://your-ngrok-domain.ngrok-free.app
SHOPIFY_API_VERSION=2025-07
```

If you run the app using:

```
shopify app dev
```

the Shopify CLI will guide you through connecting a Partner app and will manage **shopify.app.toml** and the corresponding environment for you. The snippet above is mainly for reference, in case you configure things manually.

## Setup & Run (in *your* dev store)

This repo is a standard **Shopify Remix app** created with the Shopify CLI.  
You don’t need to recreate the app scaffold — just attach it to your own dev app + store and run it.

### 1. Prerequisites

- **Node.js** 20+
- **npm** (or pnpm / yarn if you prefer)
- **Shopify CLI** (v3+)
- A **Shopify Partner** account
- A **dev store** connected to your Partner account

---

### 2. Clone & install

```bash
git clone <this-repo-url>
cd <this-repo-folder>
npm install
```

### 3. Connect to your Shopify app & dev store

From inside the project folder, run:

```
shopify app dev
```

The Shopify CLI will:

- Ask you to log in (if you aren’t already).
- Let you select or create an app in your Partner account.
- Let you select a dev store to install the app on.
- Start an HTTPS tunnel (ngrok or Cloudflare) and update shopify.app.toml for you.

💡 Scopes

The app is built to use:

```
read_products, write_products
```

Make sure the app in your Partner dashboard has these scopes.
(They can also be defined in shopify.app.toml and synced by the CLI.)

When **shopify app dev** finishes, it will open your dev store’s Admin and prompt you to install the app (if it’s not installed yet).

## 4. Running the app

After shopify app dev is running:

- Go to your dev store’s Admin.
- Navigate to Apps → [tagger-app].

The app will open embedded in the Shopify Admin (via App Bridge).

No manual .env wiring is required for this demo — the Shopify CLI and shopify.app.toml handle the app credentials and URLs.


## Brief Notes on Rate-Limit & Pagination Approach

### Pagination

- All product fetching goes through a helper:

  ```js
  fetchAllProducts(admin, query);
  ```
- Uses the Shopify Admin GraphQL products connection:
```
products(first: $first, after: $after, query: $query)
```

- Uses first: 100 as the page size and loops while pageInfo.hasNextPage is true, passing endCursor as after.

- Accumulates all products into a single array, which is then:

    - filtered by keyword locally (case-insensitive), and 
    - used for both Preview (count + first 10) and Apply tag.
This lets the app safely handle 1,000+ products.

### Rate-Limit Handling

- All Admin API calls go through a wrapper:
```
safeGraphQL(admin, query, variables);
```

- If Shopify returns HTTP 429, the function:

    - waits (simple backoff per attempt), then

    - retries up to a small maximum number of attempts.

- Uses the x-shopify-shop-api-call-limit header:

    - Parses used/total and, if the ratio is > 0.8, waits 1 second before continuing.

- The bulk-tagging logic is idempotent:

    - Products that already have the tag are skipped, which naturally reduces redundant API calls on repeated runs.

Together, this keeps the app responsive while respecting Shopify’s API limits during bulk operations.
