'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

type MarketKey = 'US' | 'CA' | 'EU' | 'UK';

interface Variant {
  id: string;
  title: string;
  prices: Record<MarketKey, number | null>;
}
interface Discount {
  key: string;
  name: string;
  kind: 'code' | 'automatic';
  active: boolean;
  percentage: number | null; // 0–1, full precision
  minQuantity: number | null;
}
interface PriceListData {
  product: { id: string; title: string; variants: Variant[] };
  discounts: Discount[];
  fetchedAt: string;
}
interface ProductOption { id: string; title: string }

// ── Collection view types ────────────────────────────────────────────────────
interface CollectionProduct {
  id: string;
  title: string;
  status: string;
  variants: Variant[];
}
interface Subcollection {
  id: string;
  title: string;
  handle: string;
  productCount: number;
  productIds: string[];
}
interface CollectionData {
  collection: { id: string; title: string; handle: string; productCount: number };
  subcollections: Subcollection[];
  products: CollectionProduct[];
  discounts: Discount[];
  fetchedAt: string;
}

// Hard-coded parent collections for the top-level picker. These are the two
// scopes the operator cares about; adding more is a one-line change.
const COLLECTION_PRESETS: { handle: string; label: string }[] = [
  { handle: 'magic-store',  label: 'Magic Store'  },
  { handle: 'family-store', label: 'Family Store' },
];

const MARKETS: { key: MarketKey; label: string; symbol: string }[] = [
  { key: 'US', label: 'USA',    symbol: '$'  },
  { key: 'CA', label: 'Canada', symbol: 'C$' },
  { key: 'EU', label: 'EU',     symbol: '€'  },
  { key: 'UK', label: 'UK',     symbol: '£'  },
];

const fmt = (symbol: string, amount: number | null) =>
  amount === null ? '—' : `${symbol}${amount.toFixed(2)}`;

// 0.15 → "15%", 0.125 → "12.5%"
const pctLabel = (p: number | null) =>
  p === null ? '?' : `${parseFloat((p * 100).toFixed(2))}%`;

const numericId = (gid: string) => gid.split('/').pop() ?? gid;

const cellStyle: React.CSSProperties = {
  padding: '8px 14px',
  borderBottom: '1px solid #e5e7eb',
  textAlign: 'right',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
};
const headStyle: React.CSSProperties = {
  ...cellStyle,
  textAlign: 'right',
  fontWeight: 600,
  background: '#f9fafb',
  borderBottom: '2px solid #d1d5db',
};
const labelCell: React.CSSProperties = { ...cellStyle, textAlign: 'left', fontWeight: 500 };
const tableStyle: React.CSSProperties = {
  borderCollapse: 'collapse',
  minWidth: 480,
  fontSize: 14,
  background: '#fff',
  border: '1px solid #e5e7eb',
};
const h2Style: React.CSSProperties = { fontSize: 18, fontWeight: 700, margin: '32px 0 12px' };

function InactiveRow({ name, extraCols }: { name: string; extraCols: number }) {
  return (
    <tr style={{ color: '#9ca3af', background: '#f9fafb' }}>
      <td style={{ ...labelCell, fontWeight: 400 }}>{name}</td>
      <td style={{ ...cellStyle, textAlign: 'left', fontStyle: 'italic' }} colSpan={extraCols}>
        not active
      </td>
    </tr>
  );
}

export default function PriceListClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const productParam = searchParams.get('product') ?? '';
  // View is driven by the URL so it survives reloads and is shareable.
  // view=collection activates the grouped browse; absence = per-product view.
  const viewParam = searchParams.get('view') ?? 'product';
  const collectionHandleParam = searchParams.get('handle') ?? 'magic-store';

  const [data, setData] = useState<PriceListData | null>(null);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Collection view state is loaded on demand (only when viewParam==='collection')
  const [collectionData, setCollectionData] = useState<CollectionData | null>(null);
  const [collectionLoading, setCollectionLoading] = useState(false);
  const [collectionError, setCollectionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const q = productParam ? `?product=${encodeURIComponent(productParam)}` : '';
      const res = await fetch(`/api/price-list${q}`, { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setData(json);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [productParam]);

  useEffect(() => { load(); }, [load]);

  // Collection loader — triggered by view/handle URL params.
  const loadCollection = useCallback(async (handle: string) => {
    setCollectionLoading(true);
    setCollectionError(null);
    try {
      const res = await fetch(`/api/price-list?view=collection&handle=${encodeURIComponent(handle)}`, { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setCollectionData(json);
    } catch (err) {
      setCollectionError((err as Error).message);
    } finally {
      setCollectionLoading(false);
    }
  }, []);

  useEffect(() => {
    if (viewParam === 'collection') loadCollection(collectionHandleParam);
  }, [viewParam, collectionHandleParam, loadCollection]);

  // Product picker options load once; failure just leaves the dropdown empty.
  useEffect(() => {
    fetch('/api/price-list?list=true', { cache: 'no-store' })
      .then(r => r.json())
      .then(j => setProducts(j.products ?? []))
      .catch(() => {});
  }, []);

  const selectProduct = (gid: string) => {
    router.replace(`/dashboard/admin/price-list?product=${numericId(gid)}`);
  };

  const [idInput, setIdInput] = useState('');
  const submitId = (e: React.FormEvent) => {
    e.preventDefault();
    const id = numericId(idInput.trim());
    if (id) selectProduct(id);
  };

  // Switch view by updating URL params (preserves "product" context if present).
  const switchView = (next: 'product' | 'collection', handle?: string) => {
    const sp = new URLSearchParams();
    if (next === 'collection') {
      sp.set('view', 'collection');
      sp.set('handle', handle ?? collectionHandleParam);
    } else if (productParam) {
      sp.set('product', productParam);
    }
    const qs = sp.toString();
    router.replace(`/dashboard/admin/price-list${qs ? `?${qs}` : ''}`);
  };

  // Top-of-page view tabs — always rendered, even on initial load.
  const Tabs = (
    <div style={{ display: 'flex', gap: 2, padding: 2, background: '#f3f4f6', borderRadius: 8, width: 'fit-content' }}>
      <button
        onClick={() => switchView('product')}
        style={{
          padding: '6px 14px', fontSize: 13, fontWeight: 600, borderRadius: 6,
          border: 'none', cursor: 'pointer',
          background: viewParam !== 'collection' ? '#fff' : 'transparent',
          color: viewParam !== 'collection' ? '#111827' : '#6b7280',
          boxShadow: viewParam !== 'collection' ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
        }}
      >
        Single product
      </button>
      <button
        onClick={() => switchView('collection')}
        style={{
          padding: '6px 14px', fontSize: 13, fontWeight: 600, borderRadius: 6,
          border: 'none', cursor: 'pointer',
          background: viewParam === 'collection' ? '#fff' : 'transparent',
          color: viewParam === 'collection' ? '#111827' : '#6b7280',
          boxShadow: viewParam === 'collection' ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
        }}
      >
        Collections
      </button>
    </div>
  );

  // Collection view short-circuits the rest of the per-product render.
  if (viewParam === 'collection') {
    return (
      <div style={{ padding: '24px 32px 64px', fontFamily: 'system-ui, sans-serif', color: '#111827', maxWidth: 1800 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
          <h1 style={{ fontSize: 24, fontWeight: 800, margin: 0 }}>Price List</h1>
          {Tabs}
          <select
            value={collectionHandleParam}
            onChange={e => switchView('collection', e.target.value)}
            style={{ padding: '5px 8px', fontSize: 13, border: '1px solid #d1d5db', borderRadius: 6 }}
          >
            {COLLECTION_PRESETS.map(c => (
              <option key={c.handle} value={c.handle}>{c.label}</option>
            ))}
          </select>
          <button
            onClick={() => loadCollection(collectionHandleParam)}
            disabled={collectionLoading}
            style={{ padding: '6px 14px', fontSize: 13, cursor: collectionLoading ? 'wait' : 'pointer', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff' }}
          >
            {collectionLoading ? 'Refreshing…' : 'Refresh'}
          </button>
          {collectionData && (
            <span style={{ fontSize: 13, color: '#6b7280' }}>
              {collectionData.collection.productCount} products · {collectionData.subcollections.length} sub-collections · refreshed {new Date(collectionData.fetchedAt).toLocaleString()}
            </span>
          )}
        </div>
        {collectionError && (
          <p style={{ color: '#dc2626' }}>Failed to load: {collectionError}</p>
        )}
        {collectionLoading && !collectionData && (
          <p style={{ color: '#6b7280' }}>Loading {collectionHandleParam} with every variant × 4 markets…</p>
        )}
        {collectionData && <CollectionView data={collectionData} />}
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div style={{ padding: 32, fontFamily: 'system-ui, sans-serif' }}>
        <div style={{ marginBottom: 20 }}>{Tabs}</div>
        Loading live prices from Shopify…
      </div>
    );
  }
  if (error && !data) {
    return (
      <div style={{ padding: 32, fontFamily: 'system-ui, sans-serif' }}>
        <div style={{ marginBottom: 20 }}>{Tabs}</div>
        <p style={{ color: '#dc2626' }}>Failed to load: {error}</p>
        <button onClick={load} style={{ marginTop: 8, padding: '6px 14px', cursor: 'pointer' }}>Retry</button>
      </div>
    );
  }
  if (!data) return null;

  const { product, discounts, fetchedAt } = data;

  // Sort by discount depth ascending; unknown-percentage (inactive) rows last.
  const sortedDiscounts = [...discounts].sort((a, b) => {
    if (a.percentage === null && b.percentage === null) return 0;
    if (a.percentage === null) return 1;
    if (b.percentage === null) return -1;
    return a.percentage - b.percentage;
  });

  const bundles = discounts.filter(d => d.key.startsWith('bundle'));
  // Bundle baskets are priced on the smallest (first) variant.
  const bundleVariant = product.variants[0] ?? null;

  return (
    <div style={{ padding: '24px 32px 64px', fontFamily: 'system-ui, sans-serif', color: '#111827', maxWidth: 1520 }}>
      <div style={{ marginBottom: 14 }}>{Tabs}</div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 16, flexWrap: 'wrap' }}>
        <h1 style={{ fontSize: 24, fontWeight: 800, margin: 0 }}>Price List — {product.title}</h1>
        {products.length > 0 && (
          <select
            value={product.id}
            onChange={e => selectProduct(e.target.value)}
            disabled={loading}
            style={{ padding: '5px 8px', fontSize: 13, border: '1px solid #d1d5db', borderRadius: 6, maxWidth: 360 }}
          >
            {!products.some(p => p.id === product.id) && (
              <option value={product.id}>{product.title} — {numericId(product.id)}</option>
            )}
            {products.map(p => (
              <option key={p.id} value={p.id}>{p.title} — {numericId(p.id)}</option>
            ))}
          </select>
        )}
        <span style={{ fontSize: 13, color: '#6b7280' }}>
          Last refreshed: {new Date(fetchedAt).toLocaleString()}
        </span>
        <button
          onClick={load}
          disabled={loading}
          style={{
            padding: '6px 14px', fontSize: 13, cursor: loading ? 'wait' : 'pointer',
            border: '1px solid #d1d5db', borderRadius: 6, background: '#fff',
          }}
        >
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
        {error && <span style={{ color: '#dc2626', fontSize: 13 }}>refresh failed: {error}</span>}
      </div>

      <form onSubmit={submitId} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
        <label htmlFor="product-id-input" style={{ fontSize: 13, color: '#6b7280' }}>
          Product ID:
        </label>
        <input
          id="product-id-input"
          value={idInput}
          onChange={e => setIdInput(e.target.value)}
          placeholder={numericId(product.id)}
          inputMode="numeric"
          style={{
            padding: '5px 8px', fontSize: 13, border: '1px solid #d1d5db',
            borderRadius: 6, width: 160, fontVariantNumeric: 'tabular-nums',
          }}
        />
        <button
          type="submit"
          disabled={loading || !idInput.trim()}
          style={{
            padding: '5px 14px', fontSize: 13, border: '1px solid #d1d5db',
            borderRadius: 6, background: '#fff',
            cursor: loading || !idInput.trim() ? 'default' : 'pointer',
          }}
        >
          View prices
        </button>
      </form>

      {/* SECTION 1 — Base Prices */}
      <h2 style={h2Style}>Base Prices</h2>
      <table style={tableStyle}>
        <thead>
          <tr>
            <th style={{ ...headStyle, textAlign: 'left' }}>Variant</th>
            {MARKETS.map(m => <th key={m.key} style={headStyle}>{m.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {product.variants.map(v => (
            <tr key={v.id}>
              <td style={labelCell}>{v.title}</td>
              {MARKETS.map(m => (
                <td key={m.key} style={cellStyle}>{fmt(m.symbol, v.prices[m.key])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>

      {/* SECTION 2 — Discounted Unit Prices */}
      <h2 style={h2Style}>Discounted Unit Prices</h2>
      {product.variants.map(v => (
        <div key={v.id} style={{ marginBottom: 24 }}>
          <h3 style={{ fontSize: 15, fontWeight: 600, margin: '16px 0 8px' }}>{v.title}</h3>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={{ ...headStyle, textAlign: 'left' }}>Discount</th>
                {MARKETS.map(m => <th key={m.key} style={headStyle}>{m.label}</th>)}
              </tr>
            </thead>
            <tbody>
              {sortedDiscounts.map(d => (
                !d.active || d.percentage === null ? (
                  <InactiveRow key={d.key} name={d.name} extraCols={MARKETS.length} />
                ) : (
                  <tr key={d.key}>
                    <td style={labelCell}>{d.name} ({pctLabel(d.percentage)})</td>
                    {MARKETS.map(m => {
                      const base = v.prices[m.key];
                      return (
                        <td key={m.key} style={cellStyle}>
                          {fmt(m.symbol, base === null ? null : base * (1 - d.percentage!))}
                        </td>
                      );
                    })}
                  </tr>
                )
              ))}
            </tbody>
          </table>
        </div>
      ))}

      {/* SECTION 3 — Bundle Basket Totals (smallest variant) */}
      <h2 style={h2Style}>Bundle Basket Totals{bundleVariant ? ` (${bundleVariant.title})` : ''}</h2>
      {!bundleVariant ? (
        <p style={{ color: '#dc2626' }}>Product has no variants.</p>
      ) : (
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={{ ...headStyle, textAlign: 'left' }}>Bundle</th>
              {MARKETS.map(m => <th key={m.key} style={headStyle}>{m.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {bundles.map(d => {
              if (!d.active || d.percentage === null || d.minQuantity === null) {
                return <InactiveRow key={d.key} name={d.name} extraCols={MARKETS.length} />;
              }
              return (
                <React.Fragment key={d.key}>
                  <tr>
                    <td style={labelCell}>
                      {d.name} ({pctLabel(d.percentage)}) — min {d.minQuantity} tiles
                    </td>
                    {MARKETS.map(m => {
                      const base = bundleVariant.prices[m.key];
                      return (
                        <td key={m.key} style={cellStyle}>
                          {fmt(m.symbol, base === null ? null : base * d.minQuantity! * (1 - d.percentage!))}
                        </td>
                      );
                    })}
                  </tr>
                  <tr style={{ color: '#6b7280', fontSize: 12.5 }}>
                    <td style={{ ...cellStyle, textAlign: 'left', fontStyle: 'italic', borderBottom: '1px solid #e5e7eb' }}>
                      marginal cost per extra tile
                    </td>
                    {MARKETS.map(m => {
                      const base = bundleVariant.prices[m.key];
                      return (
                        <td key={m.key} style={{ ...cellStyle, fontStyle: 'italic' }}>
                          {fmt(m.symbol, base === null ? null : base * (1 - d.percentage!))}
                        </td>
                      );
                    })}
                  </tr>
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      )}

      <p style={{ marginTop: 24, fontSize: 12.5, color: '#6b7280' }}>
        All figures are computed live from Shopify contextual pricing and current discount
        percentages on each load. Display values are rounded to 2 decimals; computations use
        full precision.
      </p>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Collection view
// Shows one parent collection's products, grouped by sub-collection, with items
// sharing the same USA-price "fingerprint" bucketed into a single pricing group.
// Non-US markets inside a group are displayed as min–max ranges when they
// diverge, so loose grouping never hides a real price difference silently.
// Products in multiple sub-collections appear in each (per user preference).
// ─────────────────────────────────────────────────────────────────────────────

const subCellStyle: React.CSSProperties = {
  padding: '7px 12px', borderBottom: '1px solid #e5e7eb',
  textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
};
const subHeadStyle: React.CSSProperties = {
  ...subCellStyle, textAlign: 'right', fontWeight: 600, background: '#f9fafb',
  borderBottom: '2px solid #d1d5db', fontSize: 11.5, textTransform: 'uppercase', letterSpacing: '0.04em', color: '#4b5563',
};
const subLabelCell: React.CSSProperties = { ...subCellStyle, textAlign: 'left', fontWeight: 500 };
const subTable: React.CSSProperties = {
  borderCollapse: 'collapse', fontSize: 13, background: '#fff',
  border: '1px solid #e5e7eb', minWidth: 540, marginTop: 8, marginBottom: 6,
};

// Loose fingerprint: variant_title + US price only. Sorted so variant order
// doesn't affect the key. Two products at the same US prices end up in the
// same group; CA/EU/UK divergences are shown as ranges inside the group.
function usFingerprint(variants: Variant[]): string {
  return variants
    .map(v => `${v.title}|${v.prices.US ?? 'null'}`)
    .sort()
    .join('||');
}

// For non-US markets within a group: show min–max range if values vary,
// single value if identical, "—" if all null.
function summariseMarket(values: Array<number | null>): string {
  const real = values.filter((n): n is number => n !== null);
  if (real.length === 0) return '—';
  const min = Math.min(...real);
  const max = Math.max(...real);
  if (Math.abs(max - min) < 0.005) return min.toFixed(2);
  return `${min.toFixed(2)}–${max.toFixed(2)}`;
}

interface PricingGroup {
  key: string;
  products: CollectionProduct[];      // all items sharing this US-price fingerprint
  variantTitles: string[];            // from the first product, canonical order
}

function groupByFingerprint(products: CollectionProduct[]): PricingGroup[] {
  const map = new Map<string, PricingGroup>();
  for (const p of products) {
    const key = usFingerprint(p.variants);
    const existing = map.get(key);
    if (existing) {
      existing.products.push(p);
    } else {
      map.set(key, {
        key,
        products: [p],
        variantTitles: p.variants.map(v => v.title),
      });
    }
  }
  // Largest groups first (most-common price point rises to the top).
  return Array.from(map.values()).sort((a, b) => b.products.length - a.products.length);
}

function CollectionView({ data }: { data: CollectionData }) {
  // Build product-by-id map once so sub-collection renders are O(n).
  const productById = useMemo(() => {
    const m = new Map<string, CollectionProduct>();
    for (const p of data.products) m.set(p.id, p);
    return m;
  }, [data.products]);

  // Track which pricing groups are expanded (keyed "subId::fingerprint"). Groups
  // of 1 are always expanded to variant detail; groups of 2+ start collapsed.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggle = (k: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k); else next.add(k);
      return next;
    });
  };

  // Products that aren't in ANY sub-collection — surfaced in a trailing bucket
  // so the operator can see what's "unfiled" rather than silently dropping it.
  const subProductIds = new Set<string>();
  for (const s of data.subcollections) {
    for (const pid of s.productIds) subProductIds.add(pid);
  }
  const unfiled = data.products.filter(p => !subProductIds.has(p.id));

  // Active discounts shown once at the top — they apply across the collection.
  const activeDiscounts = data.discounts.filter(d => d.active && d.percentage !== null);

  return (
    <div>
      {/* Discounts strip — consolidated so we don't repeat per sub-collection */}
      {activeDiscounts.length > 0 && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 20, padding: 12, background: '#eff6ff', borderRadius: 8, border: '1px solid #bfdbfe' }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: '#1e40af', marginRight: 4 }}>Active discounts:</span>
          {activeDiscounts.map(d => (
            <span key={d.key} style={{ fontSize: 12, padding: '2px 8px', background: '#fff', border: '1px solid #bfdbfe', borderRadius: 999, color: '#1e3a8a' }}>
              {d.name} · {pctLabel(d.percentage)}{d.minQuantity ? ` · min ${d.minQuantity}` : ''}
            </span>
          ))}
        </div>
      )}

      {/* One sub-collection section per row. Each is self-contained so you can
          jump around without scrolling tangled tables. */}
      {data.subcollections.map(sub => {
        const subProducts = sub.productIds
          .map(pid => productById.get(pid))
          .filter((p): p is CollectionProduct => !!p);
        if (subProducts.length === 0) return null;
        const groups = groupByFingerprint(subProducts);
        return (
          <div key={sub.id} style={{ marginBottom: 32 }}>
            <h2 style={{ fontSize: 17, fontWeight: 700, margin: '0 0 8px', color: '#111827' }}>
              {sub.title}
              <span style={{ fontSize: 13, fontWeight: 400, color: '#6b7280', marginLeft: 10 }}>
                {subProducts.length} item{subProducts.length === 1 ? '' : 's'}
                {groups.length > 1 && ` · ${groups.length} pricing groups`}
              </span>
            </h2>
            {groups.map((g, gi) => <PricingGroupBlock key={g.key} group={g} groupIndex={gi} scopeKey={sub.id} expanded={expanded} toggle={toggle} />)}
          </div>
        );
      })}

      {unfiled.length > 0 && (
        <div style={{ marginBottom: 32 }}>
          <h2 style={{ fontSize: 17, fontWeight: 700, margin: '0 0 8px', color: '#111827' }}>
            Not in any sub-collection
            <span style={{ fontSize: 13, fontWeight: 400, color: '#6b7280', marginLeft: 10 }}>
              {unfiled.length} item{unfiled.length === 1 ? '' : 's'}
            </span>
          </h2>
          {groupByFingerprint(unfiled).map((g, gi) => (
            <PricingGroupBlock key={g.key} group={g} groupIndex={gi} scopeKey="unfiled" expanded={expanded} toggle={toggle} />
          ))}
        </div>
      )}
    </div>
  );
}

function PricingGroupBlock({
  group, groupIndex, scopeKey, expanded, toggle,
}: {
  group: PricingGroup;
  groupIndex: number;
  scopeKey: string;
  expanded: Set<string>;
  toggle: (k: string) => void;
}) {
  const key = `${scopeKey}::${group.key}`;
  // Single-product groups don't need an expand chevron — just show the product.
  const isMulti = group.products.length > 1;
  const isOpen = !isMulti || expanded.has(key);

  // First product carries the canonical variant titles; prices per variant
  // per market across all products in the group get aggregated into
  // [US (one value), CA (min–max), EU (min–max), UK (min–max)].
  const variantSummaries = group.variantTitles.map((title, vi) => {
    const us = group.products[0].variants[vi]?.prices.US ?? null;
    const caArr = group.products.map(p => p.variants[vi]?.prices.CA ?? null);
    const euArr = group.products.map(p => p.variants[vi]?.prices.EU ?? null);
    const ukArr = group.products.map(p => p.variants[vi]?.prices.UK ?? null);
    return {
      title,
      US: us === null ? '—' : us.toFixed(2),
      CA: summariseMarket(caArr),
      EU: summariseMarket(euArr),
      UK: summariseMarket(ukArr),
    };
  });

  return (
    <div style={{ marginTop: 8, padding: 12, border: '1px solid #e5e7eb', borderRadius: 8, background: '#fafafa' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, fontWeight: 700, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          Pricing group {String.fromCharCode(65 + groupIndex)}
        </span>
        <span style={{ fontSize: 13, color: '#111827' }}>
          {group.products.length} item{group.products.length === 1 ? '' : 's'}
        </span>
        {isMulti && (
          <button
            onClick={() => toggle(key)}
            style={{ marginLeft: 'auto', padding: '3px 10px', fontSize: 12, borderRadius: 6, border: '1px solid #d1d5db', background: '#fff', cursor: 'pointer' }}
          >
            {isOpen ? 'Hide items' : 'Show items'}
          </button>
        )}
      </div>

      <table style={subTable}>
        <thead>
          <tr>
            <th style={{ ...subHeadStyle, textAlign: 'left' }}>Variant</th>
            {MARKETS.map(m => <th key={m.key} style={subHeadStyle}>{m.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {variantSummaries.map(v => (
            <tr key={v.title}>
              <td style={subLabelCell}>{v.title}</td>
              <td style={subCellStyle}>{v.US === '—' ? '—' : `${MARKETS[0].symbol}${v.US}`}</td>
              <td style={subCellStyle}>{v.CA === '—' ? '—' : `${MARKETS[1].symbol}${v.CA}`}</td>
              <td style={subCellStyle}>{v.EU === '—' ? '—' : `${MARKETS[2].symbol}${v.EU}`}</td>
              <td style={subCellStyle}>{v.UK === '—' ? '—' : `${MARKETS[3].symbol}${v.UK}`}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {isOpen && (
        <div style={{ marginTop: 6 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>
            Items in this group
          </div>
          <ul style={{ margin: 0, padding: '0 0 0 18px', fontSize: 12.5, color: '#374151', columns: group.products.length > 6 ? 2 : 1, columnGap: 32 }}>
            {group.products.map(p => (
              <li key={p.id} style={{ marginBottom: 2 }}>
                <a
                  href={`https://admin.shopify.com/store/storyboards/products/${p.id.split('/').pop()}`}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: '#2563eb', textDecoration: 'none' }}
                >
                  {p.title}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
