import { json } from "@remix-run/node";
import {
  useActionData,
  useNavigation,
  useLoaderData,
  Form,
} from "react-router";
import shopify from "../shopify.server";

//
// ---------- Helpers ----------
//

// Build query for Shopify Admin API search.
// Shopify handles productType + collection.
// Keyword is ALWAYS handled locally in JS.
function buildProductQuery({ productType, collectionGid }) {
  console.log("[TAGGER] buildProductQuery input", {
    productType,
    collectionGid,
  });

  const parts = [];

  if (productType) {
    const pt = productType.trim().replace(/"/g, '\\"');
    parts.push(`product_type:"${pt}"`);
  }

  if (collectionGid) {
    const numericId = extractNumericId(collectionGid);
    if (numericId) {
      parts.push(`collection_id:${numericId}`);
    }
  }

  // No structured filters → no query arg → Shopify returns all products.
  if (!parts.length) {
    console.log("[TAGGER] buildProductQuery output: undefined (no filters)");
    return undefined;
  }

  const query = parts.join(" AND ");
  console.log("[TAGGER] buildProductQuery output", query);
  return query;
}

// Convert GraphQL GID (gid://shopify/Collection/123...) → 123
function extractNumericId(gid) {
  if (!gid) return null;
  const parts = gid.split("/");
  return parts[parts.length - 1] || null;
}

// Local keyword filter: title contains keyword (case-insensitive)
function filterByKeywordLocal(products, keyword) {
  const kw = (keyword || "").trim().toLowerCase();
  if (!kw) return products;

  const before = products.length;
  const filtered = products.filter((p) =>
    (p.title || "").toLowerCase().includes(kw),
  );

  console.log("[TAGGER] filterByKeywordLocal", {
    keyword: kw,
    before,
    after: filtered.length,
    sampleTitles: filtered.slice(0, 3).map((p) => p.title),
  });

  return filtered;
}

async function respectRateLimit(response) {
  const header = response.headers.get("x-shopify-shop-api-call-limit");
  if (!header) return;

  const [usedStr, totalStr] = header.split("/");
  const used = Number(usedStr);
  const total = Number(totalStr || 0);
  if (!total) return;

  const ratio = used / total;
  if (ratio > 0.8) {
    console.log(
      "[TAGGER] respectRateLimit: high usage ratio, sleeping 1s",
      header,
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function safeGraphQL(admin, query, variables, maxRetries = 5) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    console.log("[TAGGER] safeGraphQL attempt", {
      attempt,
      maxRetries,
      variables,
    });

    const response = await admin.graphql(query, { variables });

    if (response.status === 429 && attempt < maxRetries - 1) {
      const waitMs = 1000 * (attempt + 1);
      console.warn(
        "[TAGGER] safeGraphQL hit 429, backing off",
        waitMs,
        "ms",
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    await respectRateLimit(response);
    return response;
  }

  throw new Error("GraphQL request failed after retries");
}

// Preview: always uses pagination + local keyword filtering
async function fetchPreview(admin, query, keyword) {
  console.log("[TAGGER] fetchPreview start", { query, keyword });

  const all = await fetchAllProducts(admin, query);
  console.log("[TAGGER] fetchPreview before keyword filter", {
    totalProducts: all.length,
    keyword,
  });

  const filtered = filterByKeywordLocal(all, keyword);

  const count = filtered.length;
  const sample = filtered.slice(0, 10).map((p) => ({
    id: p.id,
    title: p.title,
  }));

  console.log("[TAGGER] fetchPreview result", {
    count,
    sampleCount: sample.length,
  });

  return { count, sample };
}

// Fetch all products, with or without a Shopify `query` argument.
async function fetchAllProducts(admin, query) {
  const pageSize = 100;
  let after = null;
  const all = [];

  const useQuery = !!query;

  console.log("[TAGGER] fetchAllProducts start", { query, useQuery });

  const gql = useQuery
    ? `
        query ProductsPage($first: Int!, $after: String, $query: String) {
          products(first: $first, after: $after, query: $query) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              title
              tags
            }
          }
        }
      `
    : `
        query ProductsPage($first: Int!, $after: String) {
          products(first: $first, after: $after) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              title
              tags
            }
          }
        }
      `;

  while (true) {
    const variables = useQuery
      ? { first: pageSize, after, query }
      : { first: pageSize, after };

    const response = await safeGraphQL(admin, gql, variables);
    const json = await response.json();
    const connection = json.data.products;
    const nodes = connection?.nodes || [];

    nodes.forEach((p) => {
      all.push({
        id: p.id,
        title: p.title,
        tags: p.tags || [],
      });
    });

    console.log("[TAGGER] fetchAllProducts page", {
      pageCount: nodes.length,
      accumulated: all.length,
      hasNextPage: connection?.pageInfo?.hasNextPage,
    });

    if (!connection.pageInfo.hasNextPage) break;
    after = connection.pageInfo.endCursor;
  }

  console.log("[TAGGER] fetchAllProducts done, total products =", all.length);
  return all;
}

// ---------- NEW: add/remove tag with audit log ----------
async function processTagForProducts(admin, products, tag, mode) {
  const requestId = `tagger-${Date.now()}`;
  const normalizedTag = tag.toLowerCase();

  console.log("[TAGGER] processTagForProducts start", {
    requestId,
    tag,
    mode,
    productCount: products.length,
  });

  let updated = 0;
  let skipped = 0;
  let failed = 0;
  const failures = [];
  const audit = [];

  for (const product of products) {
    const hasTag = product.tags.some(
      (t) => t.toLowerCase() === normalizedTag,
    );

    if (mode === "add") {
      if (hasTag) {
        skipped++;
        audit.push({
          productId: product.id,
          action: "add",
          tag,
          timestamp: new Date().toISOString(),
          status: "skipped",
          message: "Tag already present",
        });
        continue;
      }

      const newTags = [...product.tags, tag];

      try {
        const response = await safeGraphQL(
          admin,
          `
            mutation UpdateProductTags($input: ProductInput!) {
              productUpdate(input: $input) {
                product { id }
                userErrors {
                  field
                  message
                }
              }
            }
          `,
          {
            input: {
              id: product.id,
              tags: newTags,
            },
          },
        );

        const json = await response.json();
        const errors = json.data.productUpdate.userErrors || [];

        if (errors.length) {
          failed++;
          failures.push({ id: product.id, reason: errors[0].message });
          console.error(
            `[${requestId}] Failed to update product ${product.id}:`,
            errors[0].message,
          );
          audit.push({
            productId: product.id,
            action: "add",
            tag,
            timestamp: new Date().toISOString(),
            status: "failed",
            message: errors[0].message,
          });
        } else {
          updated++;
          console.log(`[${requestId}] Updated product ${product.id}`);
          audit.push({
            productId: product.id,
            action: "add",
            tag,
            timestamp: new Date().toISOString(),
            status: "updated",
            message: "Tag added",
          });
        }
      } catch (err) {
        failed++;
        failures.push({ id: product.id, reason: err.message });
        console.error(
          `[${requestId}] Exception updating product ${product.id}:`,
          err,
        );
        audit.push({
          productId: product.id,
          action: "add",
          tag,
          timestamp: new Date().toISOString(),
          status: "failed",
          message: err.message,
        });
      }
    } else if (mode === "remove") {
      if (!hasTag) {
        skipped++;
        audit.push({
          productId: product.id,
          action: "remove",
          tag,
          timestamp: new Date().toISOString(),
          status: "skipped",
          message: "Tag not present",
        });
        continue;
      }

      const newTags = product.tags.filter(
        (t) => t.toLowerCase() !== normalizedTag,
      );

      try {
        const response = await safeGraphQL(
          admin,
          `
            mutation UpdateProductTags($input: ProductInput!) {
              productUpdate(input: $input) {
                product { id }
                userErrors {
                  field
                  message
                }
              }
            }
          `,
          {
            input: {
              id: product.id,
              tags: newTags,
            },
          },
        );

        const json = await response.json();
        const errors = json.data.productUpdate.userErrors || [];

        if (errors.length) {
          failed++;
          failures.push({ id: product.id, reason: errors[0].message });
          console.error(
            `[${requestId}] Failed to update product ${product.id}:`,
            errors[0].message,
          );
          audit.push({
            productId: product.id,
            action: "remove",
            tag,
            timestamp: new Date().toISOString(),
            status: "failed",
            message: errors[0].message,
          });
        } else {
          updated++;
          console.log(`[${requestId}] Updated product ${product.id}`);
          audit.push({
            productId: product.id,
            action: "remove",
            tag,
            timestamp: new Date().toISOString(),
            status: "updated",
            message: "Tag removed",
          });
        }
      } catch (err) {
        failed++;
        failures.push({ id: product.id, reason: err.message });
        console.error(
          `[${requestId}] Exception updating product ${product.id}:`,
          err,
        );
        audit.push({
          productId: product.id,
          action: "remove",
          tag,
          timestamp: new Date().toISOString(),
          status: "failed",
          message: err.message,
        });
      }
    }
  }

  console.log("[TAGGER] processTagForProducts done", {
    requestId,
    mode,
    updated,
    skipped,
    failed,
  });

  return { requestId, mode, updated, skipped, failed, failures, audit };
}

//
// ---------- Loader: fetch collections for the dropdown ----------
//

export async function loader({ request }) {
  const { admin } = await shopify.authenticate.admin(request);

  console.log("[TAGGER] loader: fetching collections for dropdown");

  const response = await safeGraphQL(
    admin,
    `
      query CollectionsForFilter {
        collections(first: 50, sortKey: TITLE) {
          nodes {
            id
            title
            handle
          }
        }
      }
    `,
    {},
  );

  const jsonResp = await response.json();
  const collections = jsonResp.data.collections.nodes || [];

  console.log("[TAGGER] loader: collections count", collections.length);

  return json({ collections });
}

//
// ---------- Action: preview / apply ----------
//

export async function action({ request }) {
  try {
    const { admin } = await shopify.authenticate.admin(request);

    const formData = await request.formData();
    const mode = (formData.get("mode") || "").toString() || null;

    const keyword = (formData.get("keyword") || "").toString().trim();
    const productType = (formData.get("productType") || "").toString().trim();

    const rawCollection = (formData.get("collectionId") || "")
      .toString()
      .trim();

    // Treat "__ALL__" **and** "All collections" as "no collection filter"
    const collectionGid =
      !rawCollection ||
      rawCollection === "__ALL__" ||
      rawCollection === "All collections"
        ? ""
        : rawCollection;

    const tag = (formData.get("tag") || "").toString().trim();
    const tagMode = (formData.get("tagMode") || "add").toString(); // 'add' | 'remove'

    console.log("[TAGGER] action received", {
      mode,
      keyword,
      productType,
      rawCollection,
      collectionGid,
      tag,
      tagMode,
    });

    if (!mode) {
      console.warn("[TAGGER] action error: missing mode");
      return json({ mode: null, error: "Missing action mode" }, { status: 400 });
    }

    // Build Shopify query from productType + collection only.
    // Keyword is *always* applied locally.
    const query = buildProductQuery({ productType, collectionGid });
    console.log("[TAGGER] action using query", query);

    if (mode === "preview") {
      const preview = await fetchPreview(admin, query, keyword);
      console.log("[TAGGER] action PREVIEW done", {
        count: preview.count,
        sampleCount: preview.sample.length,
      });

      return json({
        mode: "preview",
        filters: { keyword, productType, collectionGid },
        preview,
      });
    }

    if (mode === "apply") {
      if (!tag) {
        console.warn("[TAGGER] action APPLY error: missing tag");
        return json(
          { mode: "apply", error: "Tag is required to apply" },
          { status: 400 },
        );
      }

      const allProducts = await fetchAllProducts(admin, query);
      console.log("[TAGGER] action APPLY products before keyword filter", {
        total: allProducts.length,
      });

      const products = filterByKeywordLocal(allProducts, keyword);

      const summary = await processTagForProducts(
        admin,
        products,
        tag,
        tagMode === "remove" ? "remove" : "add",
      );

      console.log("[TAGGER] action APPLY done", {
        totalMatched: products.length,
        updated: summary.updated,
        skipped: summary.skipped,
        failed: summary.failed,
      });

      return json({
        mode: "apply",
        filters: { keyword, productType, collectionGid, tag, tagMode },
        summary: {
          ...summary,
          totalMatched: products.length,
        },
      });
    }

    console.warn("[TAGGER] action error: unknown mode", mode);
    return json({ mode: null, error: "Unknown action" }, { status: 400 });
  } catch (err) {
    console.error("Tagger action error", err);
    return json(
      { mode: null, error: "Unexpected error running tagger" },
      { status: 500 },
    );
  }
}

//
// ---------- UI (Polaris web components) ----------
//

export default function TaggerPage() {
  const data = useActionData() || {};
  const { collections } = useLoaderData();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  const isPreview = data.mode === "preview" && data.preview;
  const isApply = data.mode === "apply" && data.summary;

  const tagMode = data.summary?.mode || data.filters?.tagMode || "add";

  return (
    <s-page size="base">
      {/* Progress */}
      {isSubmitting && (
        <s-banner tone="info" heading="Working on it">
          Processing your request…
        </s-banner>
      )}

      {/* Error / Success banners */}
      {data.error && (
        <s-banner tone="critical" heading="Something went wrong">
          {data.error}
        </s-banner>
      )}

      {isApply && (
        <s-banner
          tone={data.summary.failed ? "warning" : "success"}
          heading={
            tagMode === "remove" ? "Tag removal complete" : "Tagging complete"
          }
        >
          Action: {tagMode === "remove" ? "Remove tag" : "Add tag"}.{" "}
          Updated {data.summary.updated} products.{" "}
          {data.summary.skipped} skipped (already in correct state).{" "}
          {data.summary.failed} failed.
        </s-banner>
      )}

      {/* Main form */}
      <s-section heading="Product Tagger">
        <Form method="post">
          <s-stack gap="base">
            <s-stack gap="base">
              <s-text-field
                name="keyword"
                label="Keyword in title"
                placeholder="e.g. Shirt"
              />
              <s-text-field
                name="productType"
                label="Product type"
                placeholder="e.g. Shirt"
              />

              <s-select name="collectionId" label="Collection">
                {/* sentinel value so we can detect on server */}
                <s-option value="__ALL__">All collections</s-option>
                  {collections.map((c) => (
                    <s-option key={c.id} value={c.id}>
                       {c.title} - {c.id}
                    </s-option>
                  ))}
              </s-select>

              <s-text-field
                name="tag"
                label="Tag to apply"
                placeholder="e.g. Free Ship"
                required
              />

              {/* NEW: Action mode */}
              <s-select name="tagMode" label="Action">
                <s-option value="add">Add tag</s-option>
                <s-option value="remove">Remove tag</s-option>
              </s-select>
            </s-stack>

            <s-stack gap="base" direction="inline">
              {/* Native buttons so `mode` always posts correctly */}
              <button
                type="submit"
                name="mode"
                value="preview"
                style={{
                  padding: "0.5rem 1rem",
                  borderRadius: "4px",
                  border: "none",
                  backgroundColor: "#2563eb",
                  color: "#fff",
                  cursor: "pointer",
                }}
              >
                Preview matches
              </button>

              <button
                type="submit"
                name="mode"
                value="apply"
                style={{
                  padding: "0.5rem 1rem",
                  borderRadius: "4px",
                  border: "none",
                  backgroundColor: "#16a34a",
                  color: "#fff",
                  cursor: "pointer",
                }}
              >
                Apply tag
              </button>
            </s-stack>
          </s-stack>
        </Form>
      </s-section>

      {/* Preview section */}
      {isPreview && (
        <s-section heading="Preview">
          <p>
            <strong>{data.preview.count}</strong> matching products found. Showing{" "}
            {data.preview.sample.length}.
          </p>

          {data.preview.sample.length > 0 && (
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                fontSize: "0.9rem",
                marginTop: "0.5rem",
              }}
            >
              <thead>
                <tr>
                  <th
                    style={{
                      textAlign: "left",
                      borderBottom: "1px solid #e5e7eb",
                      padding: "0.25rem",
                    }}
                  >
                    ID
                  </th>
                  <th
                    style={{
                      textAlign: "left",
                      borderBottom: "1px solid #e5e7eb",
                      padding: "0.25rem",
                    }}
                  >
                    Title
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.preview.sample.map((p) => (
                  <tr key={p.id}>
                    <td
                      style={{
                        borderBottom: "1px solid #f3f4f6",
                        padding: "0.25rem",
                      }}
                    >
                      {p.id}
                    </td>
                    <td
                      style={{
                        borderBottom: "1px solid #f3f4f6",
                        padding: "0.25rem",
                      }}
                    >
                      {p.title}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </s-section>
      )}

      {/* Summary after Apply */}
      {isApply && data.summary && (
        <>
          <s-section heading="Summary">
            <p>Action: {tagMode === "remove" ? "Remove tag" : "Add tag"}</p>
            <p>Total matched (after keyword): {data.summary.totalMatched}</p>
            <p>Updated: {data.summary.updated}</p>
            <p>Skipped (already correct): {data.summary.skipped}</p>
            <p>Failed: {data.summary.failed}</p>
            <p>Request ID: {data.summary.requestId}</p>
          </s-section>

          {/* Audit log table: per-run log */}
          {data.summary.audit && data.summary.audit.length > 0 && (
            <s-section heading="Audit log (this run)">
              <table
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                  fontSize: "0.85rem",
                  marginTop: "0.5rem",
                }}
              >
                <thead>
                  <tr>
                    <th
                      style={{
                        textAlign: "left",
                        borderBottom: "1px solid #e5e7eb",
                        padding: "0.25rem",
                      }}
                    >
                      Product ID
                    </th>
                    <th
                      style={{
                        textAlign: "left",
                        borderBottom: "1px solid #e5e7eb",
                        padding: "0.25rem",
                      }}
                    >
                      Action
                    </th>
                    <th
                      style={{
                        textAlign: "left",
                        borderBottom: "1px solid #e5e7eb",
                        padding: "0.25rem",
                      }}
                    >
                      Tag
                    </th>
                    <th
                      style={{
                        textAlign: "left",
                        borderBottom: "1px solid #e5e7eb",
                        padding: "0.25rem",
                      }}
                    >
                      Status
                    </th>
                    <th
                      style={{
                        textAlign: "left",
                        borderBottom: "1px solid #e5e7eb",
                        padding: "0.25rem",
                      }}
                    >
                      Timestamp
                    </th>
                    <th
                      style={{
                        textAlign: "left",
                        borderBottom: "1px solid #e5e7eb",
                        padding: "0.25rem",
                      }}
                    >
                      Message
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.summary.audit.slice(0, 50).map((row, idx) => (
                    <tr key={`${row.productId}-${idx}`}>
                      <td
                        style={{
                          borderBottom: "1px solid #f3f4f6",
                          padding: "0.25rem",
                        }}
                      >
                        {row.productId}
                      </td>
                      <td
                        style={{
                          borderBottom: "1px solid #f3f4f6",
                          padding: "0.25rem",
                        }}
                      >
                        {row.action}
                      </td>
                      <td
                        style={{
                          borderBottom: "1px solid #f3f4f6",
                          padding: "0.25rem",
                        }}
                      >
                        {row.tag}
                      </td>
                      <td
                        style={{
                          borderBottom: "1px solid #f3f4f6",
                          padding: "0.25rem",
                        }}
                      >
                        {row.status}
                      </td>
                      <td
                        style={{
                          borderBottom: "1px solid #f3f4f6",
                          padding: "0.25rem",
                        }}
                      >
                        {row.timestamp}
                      </td>
                      <td
                        style={{
                          borderBottom: "1px solid #f3f4f6",
                          padding: "0.25rem",
                        }}
                      >
                        {row.message}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </s-section>
          )}
        </>
      )}
    </s-page>
  );
}
