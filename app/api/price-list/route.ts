import { NextRequest, NextResponse } from 'next/server';
import { shopifyGraphQL } from '@/lib/shopify';
import { getAdminSessionUser } from '@/lib/admin-session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Default product when none is selected: "Magic Portraits".
const DEFAULT_PRODUCT_ID = 'gid://shopify/Product/8471707222212';

// Markets: US→USA, CA→Canada, DE→EU, GB→UK (aliased in the GraphQL query below).
// Discounts to surface. `match` is compared (case-insensitively) against the
// discount title AND its codes, so either can drift on the Shopify side.
const WANTED_DISCOUNTS = [
  { key: 'magic',    match: 'MAGIC DISCOUNT', kind: 'code' },
  { key: 'bundle6',  match: 'BUNDLE6',        kind: 'code' },
  { key: 'bundle8',  match: 'BUNDLE8',        kind: 'code' },
  { key: 'bundle10', match: 'BUNDLE10',       kind: 'code' },
  { key: 'vipoff',   match: 'VIP-OFF',        kind: 'automatic' },
  { key: 'vipdeal',  match: 'VIP Deal',       kind: 'code' },
] as const;

interface Money { amount: string; currencyCode: string }
interface VariantNode {
  id: string;
  title: string;
  us: { price: Money } | null;
  ca: { price: Money } | null;
  de: { price: Money } | null;
  gb: { price: Money } | null;
}
interface DiscountValue { __typename: string; percentage?: number }
interface DiscountShape {
  __typename: string;
  title?: string;
  status?: string;
  codes?: { nodes: { code: string }[] };
  customerGets?: { value: DiscountValue };
  minimumRequirement?: { __typename: string; greaterThanOrEqualToQuantity?: string } | null;
}
interface PriceListQuery {
  product: { id: string; title: string; variants: { nodes: VariantNode[] } } | null;
  discountNodes: { nodes: { id: string; discount: DiscountShape }[] };
}
interface ProductListQuery {
  products: { nodes: { id: string; title: string; status: string }[] };
}

const QUERY = /* GraphQL */ `
  query PriceList($id: ID!) {
    product(id: $id) {
      id
      title
      variants(first: 50) {
        nodes {
          id
          title
          us: contextualPricing(context: { country: US }) { price { amount currencyCode } }
          ca: contextualPricing(context: { country: CA }) { price { amount currencyCode } }
          de: contextualPricing(context: { country: DE }) { price { amount currencyCode } }
          gb: contextualPricing(context: { country: GB }) { price { amount currencyCode } }
        }
      }
    }
    discountNodes(first: 250) {
      nodes {
        id
        discount {
          __typename
          ... on DiscountCodeBasic {
            title
            status
            codes(first: 10) { nodes { code } }
            customerGets { value { __typename ... on DiscountPercentage { percentage } } }
            minimumRequirement { __typename ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity } }
          }
          ... on DiscountAutomaticBasic {
            title
            status
            customerGets { value { __typename ... on DiscountPercentage { percentage } } }
            minimumRequirement { __typename ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity } }
          }
        }
      }
    }
  }
`;

const PRODUCTS_QUERY = /* GraphQL */ `
  query PriceListProducts {
    products(first: 250, sortKey: TITLE, query: "status:active") {
      nodes { id title status }
    }
  }
`;

// Collection view: parent collection + all its sub-collections (identified by
// handle prefix convention — e.g. handle "magic-store" has children
// "magic-store-hoodies", "magic-store-wall-art" …) + every product in the
// parent with its full variant prices across all four markets.
//
// Everything in one round-trip; the nested products edge with contextualPricing
// per variant × 4 markets is the heavy part. 100 products × ~5 variants ×
// 4 markets ≈ 2000 price lookups, well within Shopify's bulk-cost budget.
const COLLECTION_QUERY = /* GraphQL */ `
  query PriceListCollection($handle: String!, $subPrefix: String!) {
    parent: collectionByIdentifier(identifier: {handle: $handle}) {
      id
      title
      handle
      productsCount { count }
      products(first: 250, sortKey: TITLE) {
        nodes {
          id
          title
          status
          variants(first: 50) {
            nodes {
              id
              title
              us: contextualPricing(context: { country: US }) { price { amount currencyCode } }
              ca: contextualPricing(context: { country: CA }) { price { amount currencyCode } }
              de: contextualPricing(context: { country: DE }) { price { amount currencyCode } }
              gb: contextualPricing(context: { country: GB }) { price { amount currencyCode } }
            }
          }
        }
      }
    }
    subs: collections(first: 50, query: $subPrefix, sortKey: TITLE) {
      nodes {
        id
        title
        handle
        productsCount { count }
        products(first: 250) {
          nodes { id }
        }
      }
    }
  }
`;

// A sub-collection is any collection whose handle starts with the parent's
// handle followed by a hyphen. "family-store" matches "family-store-clothing"
// but NOT the parent itself (filtered out below).
function collectionSearchPrefix(parentHandle: string): string {
  return `handle:${parentHandle}-*`;
}

interface CollectionProductVariant {
  id: string; title: string;
  us: { price: Money } | null;
  ca: { price: Money } | null;
  de: { price: Money } | null;
  gb: { price: Money } | null;
}
interface CollectionProduct {
  id: string; title: string; status: string;
  variants: { nodes: CollectionProductVariant[] };
}
interface CollectionNode {
  id: string; title: string; handle: string;
  productsCount: { count: number };
  products: { nodes: { id: string }[] };
}
interface CollectionQuery {
  // The parent collection returns products with full variant/pricing data,
  // while sub-collections return only product ids (see the GraphQL query).
  // Intersecting with Omit removes CollectionNode's thin products type so
  // the richer CollectionProduct shape wins.
  parent: (Omit<CollectionNode, 'products'> & { products: { nodes: CollectionProduct[] } }) | null;
  subs: { nodes: CollectionNode[] };
}

const norm = (s: string) => s.trim().toUpperCase();

function matchesDiscount(d: DiscountShape, match: string): boolean {
  const target = norm(match);
  if (d.title && norm(d.title) === target) return true;
  return (d.codes?.nodes ?? []).some(c => norm(c.code) === target);
}

// Accept either a bare numeric ID or a full product gid.
function resolveProductId(raw: string | null): string | null {
  if (!raw) return DEFAULT_PRODUCT_ID;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return `gid://shopify/Product/${trimmed}`;
  if (/^gid:\/\/shopify\/Product\/\d+$/.test(trimmed)) return trimmed;
  return null;
}

export async function GET(req: NextRequest) {
  const user = await getAdminSessionUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  // ?view=collection&handle=magic-store → grouped collection view with
  // sub-collection buckets + per-product variant prices for all 4 markets.
  if (req.nextUrl.searchParams.get('view') === 'collection') {
    const handle = (req.nextUrl.searchParams.get('handle') ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(handle)) {
      return NextResponse.json({ error: 'Invalid handle' }, { status: 400 });
    }

    try {
      const [data, discountsPayload] = await Promise.all([
        shopifyGraphQL<CollectionQuery>(COLLECTION_QUERY, {
          handle,
          subPrefix: collectionSearchPrefix(handle),
        }),
        // Reuse the existing discount list (not product-specific).
        shopifyGraphQL<PriceListQuery>(QUERY, { id: DEFAULT_PRODUCT_ID }),
      ]);

      if (!data.parent) {
        return NextResponse.json({ error: `Collection "${handle}" not found` }, { status: 404 });
      }

      // Normalise products: pull variants into a flat shape identical to the
      // per-product endpoint so the client can reuse the same rendering logic.
      const products = data.parent.products.nodes.map(p => ({
        id: p.id,
        title: p.title,
        status: p.status,
        variants: [...p.variants.nodes]
          .sort((a, b) => (parseInt(a.title, 10) || 0) - (parseInt(b.title, 10) || 0))
          .map(v => ({
            id: v.id,
            title: v.title,
            prices: {
              US: v.us ? Number(v.us.price.amount) : null,
              CA: v.ca ? Number(v.ca.price.amount) : null,
              EU: v.de ? Number(v.de.price.amount) : null,
              UK: v.gb ? Number(v.gb.price.amount) : null,
            },
          })),
      }));

      // Sub-collections: drop the parent itself if the handle prefix search
      // accidentally returns it (defensive — shouldn't happen with the "-*"
      // pattern but handles like "magic-store2" would).
      const subcollections = data.subs.nodes
        .filter(c => c.handle !== handle && c.handle.startsWith(`${handle}-`))
        .map(c => ({
          id: c.id,
          title: c.title,
          handle: c.handle,
          productCount: c.productsCount.count,
          productIds: c.products.nodes.map(n => n.id),
        }));

      // Discount list reused from the existing endpoint — strip the product
      // payload and reshape just the discounts block.
      const allDiscounts = discountsPayload.discountNodes.nodes.map(n => n.discount);
      const discounts = WANTED_DISCOUNTS.map(w => {
        const found = allDiscounts.find(d => {
          const isAuto = d.__typename.startsWith('DiscountAutomatic');
          if (w.kind === 'automatic' && !isAuto) return false;
          if (w.kind === 'code' && isAuto) return false;
          return matchesDiscount(d, w.match);
        });
        const value = found?.customerGets?.value;
        const percentage = value?.__typename === 'DiscountPercentage' && typeof value.percentage === 'number' ? value.percentage : null;
        const minReq = found?.minimumRequirement;
        const minQuantity = minReq?.__typename === 'DiscountMinimumQuantity' && minReq.greaterThanOrEqualToQuantity
          ? parseInt(minReq.greaterThanOrEqualToQuantity, 10) : null;
        return { key: w.key, name: w.match, kind: w.kind, active: !!found && found.status === 'ACTIVE' && percentage !== null, percentage, minQuantity };
      });

      return NextResponse.json({
        collection: {
          id: data.parent.id,
          title: data.parent.title,
          handle: data.parent.handle,
          productCount: data.parent.productsCount.count,
        },
        subcollections,
        products,
        discounts,
        fetchedAt: new Date().toISOString(),
      });
    } catch (err) {
      return NextResponse.json({ error: (err as Error).message }, { status: 502 });
    }
  }

  // ?list=true → lightweight product picker payload.
  if (req.nextUrl.searchParams.get('list') === 'true') {
    try {
      const data = await shopifyGraphQL<ProductListQuery>(PRODUCTS_QUERY);
      return NextResponse.json({
        products: data.products.nodes.map(p => ({ id: p.id, title: p.title })),
      });
    } catch (err) {
      return NextResponse.json({ error: (err as Error).message }, { status: 502 });
    }
  }

  const productId = resolveProductId(req.nextUrl.searchParams.get('product'));
  if (!productId) {
    return NextResponse.json({ error: 'Invalid product parameter' }, { status: 400 });
  }

  try {
    const data = await shopifyGraphQL<PriceListQuery>(QUERY, { id: productId });
    if (!data.product) {
      return NextResponse.json({ error: `Product ${productId} not found` }, { status: 404 });
    }

    // Sort variants by leading numeric size when present (8x8, 12x12, 16x16);
    // non-numeric titles keep Shopify's order (sort is stable).
    const variants = [...data.product.variants.nodes]
      .sort((a, b) => (parseInt(a.title, 10) || 0) - (parseInt(b.title, 10) || 0))
      .map(v => ({
        id: v.id,
        title: v.title,
        prices: {
          US: v.us ? Number(v.us.price.amount) : null,
          CA: v.ca ? Number(v.ca.price.amount) : null,
          EU: v.de ? Number(v.de.price.amount) : null,
          UK: v.gb ? Number(v.gb.price.amount) : null,
        },
      }));

    const allDiscounts = data.discountNodes.nodes.map(n => n.discount);
    const discounts = WANTED_DISCOUNTS.map(w => {
      const found = allDiscounts.find(d => {
        const isAuto = d.__typename.startsWith('DiscountAutomatic');
        if (w.kind === 'automatic' && !isAuto) return false;
        if (w.kind === 'code' && isAuto) return false;
        return matchesDiscount(d, w.match);
      });
      const value = found?.customerGets?.value;
      const percentage = value?.__typename === 'DiscountPercentage' && typeof value.percentage === 'number'
        ? value.percentage
        : null;
      const minReq = found?.minimumRequirement;
      const minQuantity = minReq?.__typename === 'DiscountMinimumQuantity' && minReq.greaterThanOrEqualToQuantity
        ? parseInt(minReq.greaterThanOrEqualToQuantity, 10)
        : null;
      return {
        key: w.key,
        name: w.match,
        kind: w.kind,
        active: !!found && found.status === 'ACTIVE' && percentage !== null,
        percentage,
        minQuantity,
      };
    });

    return NextResponse.json({
      product: { id: data.product.id, title: data.product.title, variants },
      discounts,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 502 });
  }
}
