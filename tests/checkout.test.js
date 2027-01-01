import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import {
  CheckoutValidationError,
  FREE_SHIPPING_THRESHOLD_JPY,
  SHIPPING_FEE_JPY,
  buildCheckoutSessionParams,
  calculateShippingAmount,
  createCheckoutHandler,
  loadProducts,
  resolveBaseUrl
} from '../lib/checkout.js';
import realHandler from '../api/create-checkout-session.js';

function createMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: null,
    ended: false,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.ended = true;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    }
  };
}

function makeInStockProducts() {
  return loadProducts().map(p => ({
    ...p,
    status: 'in_stock',
    stock: 10
  }));
}

test('loadProducts reads canonical js/products.json with all 3 products', () => {
  const products = loadProducts();
  assert.equal(products.length, 3);
  assert.deepEqual(
    products.map(p => p.id),
    ['ld-005', 'ld-006', 'ld-007']
  );
  for (const p of products) {
    assert.equal(p.price, 3600);
  }
});

test('Problem 1: rejects tampered price / name / unexpected fields with 400', () => {
  const products = makeInStockProducts();

  const tamperedPayloads = [
    { items: [{ id: 'ld-005', quantity: 1, price: 100 }] },
    { items: [{ id: 'ld-005', quantity: 1, unit_amount: 100 }] },
    { items: [{ id: 'ld-005', quantity: 1, amount: 100 }] },
    { items: [{ id: 'ld-005', quantity: 1, name: '偽の商品' }] },
    { items: [{ id: 'ld-005', quantity: 1, subtitle: '改ざん' }] }
  ];

  for (const body of tamperedPayloads) {
    assert.throws(
      () => buildCheckoutSessionParams({ body, products, origin: 'https://infil-design.vercel.app' }),
      (err) => {
        assert.ok(err instanceof CheckoutValidationError);
        assert.equal(err.statusCode, 400);
        assert.equal(err.code, 'UNEXPECTED_ITEM_FIELD');
        return true;
      }
    );
  }
});

test('Problem 1: rejects unknown product IDs and invalid quantities with 400', () => {
  const products = makeInStockProducts();

  // Unknown ID
  assert.throws(
    () => buildCheckoutSessionParams({
      body: { items: [{ id: 'unknown-999', quantity: 1 }] },
      products,
      origin: 'https://infil-design.vercel.app'
    }),
    (err) => err instanceof CheckoutValidationError && err.statusCode === 400 && err.code === 'UNKNOWN_PRODUCT'
  );

  // Invalid quantities: 0, negative, float, string, huge
  for (const badQty of [0, -1, 1.5, '1', null, undefined, NaN, 21, 9999]) {
    assert.throws(
      () => buildCheckoutSessionParams({
        body: { items: [{ id: 'ld-005', quantity: badQty }] },
        products,
        origin: 'https://infil-design.vercel.app'
      }),
      (err) => err instanceof CheckoutValidationError && err.statusCode === 400 && err.code === 'INVALID_QUANTITY'
    );
  }

  // Exceeding stock directly
  assert.throws(
    () => buildCheckoutSessionParams({
      body: { items: [{ id: 'ld-005', quantity: 11 }] },
      products,
      origin: 'https://infil-design.vercel.app'
    }),
    (err) => err instanceof CheckoutValidationError && err.statusCode === 400 && err.code === 'INSUFFICIENT_STOCK'
  );

  // Exceeding stock via duplicate IDs in items array
  assert.throws(
    () => buildCheckoutSessionParams({
      body: {
        items: [
          { id: 'ld-005', quantity: 6 },
          { id: 'ld-005', quantity: 5 }
        ]
      },
      products,
      origin: 'https://infil-design.vercel.app'
    }),
    (err) => err instanceof CheckoutValidationError && err.statusCode === 400 && err.code === 'INSUFFICIENT_STOCK'
  );
});

test('Problem 1: rejects preparing and out-of-stock products with 400', () => {
  // Real js/products.json currently has all products as status: "preparing", stock: 0
  const currentCatalog = loadProducts();
  for (const prod of currentCatalog) {
    assert.throws(
      () => buildCheckoutSessionParams({
        body: { items: [{ id: prod.id, quantity: 1 }] },
        products: currentCatalog,
        origin: 'https://infil-design.vercel.app'
      }),
      (err) => err instanceof CheckoutValidationError && err.statusCode === 400 && err.code === 'PRODUCT_NOT_AVAILABLE'
    );
  }

  // status: "in_stock" but stock: 0
  const outOfStockCatalog = makeInStockProducts().map(p =>
    p.id === 'ld-005' ? { ...p, stock: 0 } : p
  );
  assert.throws(
    () => buildCheckoutSessionParams({
      body: { items: [{ id: 'ld-005', quantity: 1 }] },
      products: outOfStockCatalog,
      origin: 'https://infil-design.vercel.app'
    }),
    (err) => err instanceof CheckoutValidationError && err.statusCode === 400 && err.code === 'OUT_OF_STOCK'
  );

  // status: "preparing" even if stock > 0
  const preparingWithStockCatalog = makeInStockProducts().map(p =>
    p.id === 'ld-005' ? { ...p, status: 'preparing', stock: 10 } : p
  );
  assert.throws(
    () => buildCheckoutSessionParams({
      body: { items: [{ id: 'ld-005', quantity: 1 }] },
      products: preparingWithStockCatalog,
      origin: 'https://infil-design.vercel.app'
    }),
    (err) => err instanceof CheckoutValidationError && err.statusCode === 400 && err.code === 'PRODUCT_NOT_AVAILABLE'
  );
});

test('Problem 2: shipping fee calculation and Stripe shipping_options reflection', () => {
  assert.equal(calculateShippingAmount(3600), SHIPPING_FEE_JPY);
  assert.equal(calculateShippingAmount(9999), SHIPPING_FEE_JPY);
  assert.equal(calculateShippingAmount(FREE_SHIPPING_THRESHOLD_JPY), 0);
  assert.equal(calculateShippingAmount(10800), 0);

  const products = makeInStockProducts();

  // ¥3,600 x 1 = ¥3,600 -> shipping ¥500, total ¥4,100
  const single = buildCheckoutSessionParams({
    body: { items: [{ id: 'ld-005', quantity: 1 }] },
    products,
    origin: 'https://infil-design.vercel.app'
  });
  assert.equal(single.summary.subtotal, 3600);
  assert.equal(single.summary.shippingAmount, 500);
  assert.equal(single.summary.total, 4100);
  assert.equal(single.sessionParams.line_items.length, 1);
  assert.equal(single.sessionParams.line_items[0].price_data.unit_amount, 3600);
  assert.equal(single.sessionParams.line_items[0].price_data.product_data.name, 'オールパーパス用ロッド立て');
  assert.equal(single.sessionParams.shipping_options.length, 1);
  assert.equal(single.sessionParams.shipping_options[0].shipping_rate_data.fixed_amount.amount, 500);
  assert.equal(single.sessionParams.shipping_options[0].shipping_rate_data.fixed_amount.currency, 'jpy');
  assert.equal(single.sessionParams.payment_method_types, undefined);

  // ¥3,600 x 2 = ¥7,200 -> shipping ¥500, total ¥7,700
  const twoItems = buildCheckoutSessionParams({
    body: { items: [{ id: 'ld-005', quantity: 2 }] },
    products,
    origin: 'https://infil-design.vercel.app'
  });
  assert.equal(twoItems.summary.subtotal, 7200);
  assert.equal(twoItems.summary.shippingAmount, 500);
  assert.equal(twoItems.sessionParams.shipping_options[0].shipping_rate_data.fixed_amount.amount, 500);

  // ¥3,600 x 3 = ¥10,800 (>= ¥10,000) -> free shipping ¥0, total ¥10,800
  const freeShipping = buildCheckoutSessionParams({
    body: { items: [{ id: 'ld-005', quantity: 3 }] },
    products,
    origin: 'https://infil-design.vercel.app'
  });
  assert.equal(freeShipping.summary.subtotal, 10800);
  assert.equal(freeShipping.summary.shippingAmount, 0);
  assert.equal(freeShipping.summary.total, 10800);
  assert.equal(freeShipping.sessionParams.shipping_options[0].shipping_rate_data.fixed_amount.amount, 0);

  // Combined 3 different products = ¥10,800 -> free shipping ¥0
  const combined = buildCheckoutSessionParams({
    body: {
      items: [
        { id: 'ld-005', quantity: 1 },
        { id: 'ld-006', quantity: 1 },
        { id: 'ld-007', quantity: 1 }
      ]
    },
    products,
    origin: 'https://infil-design.vercel.app'
  });
  assert.equal(combined.summary.subtotal, 10800);
  assert.equal(combined.summary.shippingAmount, 0);
  assert.equal(combined.sessionParams.line_items.length, 3);
  assert.equal(combined.sessionParams.shipping_options[0].shipping_rate_data.fixed_amount.amount, 0);
});

test('Coupon support: cart coupon code is resolved to a Stripe discount', async () => {
  const products = makeInStockProducts();
  const { sessionParams } = buildCheckoutSessionParams({
    body: { items: [{ id: 'ld-005', quantity: 1 }] },
    products,
    origin: 'https://infil-design.vercel.app'
  });
  assert.equal(sessionParams.allow_promotion_codes, undefined);

  let capturedParams = null;
  const mockHandler = createCheckoutHandler({
    getStripeSecretKey: () => 'sk_test_mock_key',
    loadProductsFn: makeInStockProducts,
    createStripeClient: () => ({
      promotionCodes: {
        async list() { return { data: [{ id: 'promo_test_1' }] }; }
      },
      checkout: {
        sessions: {
          async create(params) {
            capturedParams = params;
            return {
              id: 'cs_test_promo',
              url: 'https://checkout.stripe.com/c/pay/cs_test_promo'
            };
          }
        }
      }
    })
  });

  const req = {
    method: 'POST',
    headers: { host: 'infil-design.vercel.app' },
    body: { items: [{ id: 'ld-005', quantity: 1 }], promotionCode: 'REVIEW500' }
  };
  const res = createMockRes();
  await mockHandler(req, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(capturedParams.discounts, [{ promotion_code: 'promo_test_1' }]);
});

test('Handler integration: creates Stripe session with server prices & shipping and blocks spoofed Origin', async () => {
  let capturedParams = null;
  const mockHandler = createCheckoutHandler({
    getStripeSecretKey: () => 'sk_test_mock_key',
    loadProductsFn: makeInStockProducts,
    createStripeClient: () => ({
      checkout: {
        sessions: {
          async create(params) {
            capturedParams = params;
            return {
              id: 'cs_test_12345',
              url: 'https://checkout.stripe.com/c/pay/cs_test_12345'
            };
          }
        }
      }
    })
  });

  const req = {
    method: 'POST',
    headers: {
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'infil-design.vercel.app',
      origin: 'https://evil-attacker.example'
    },
    body: {
      items: [{ id: 'ld-005', quantity: 1 }],
      customerEmail: 'buyer@example.com'
    }
  };
  const res = createMockRes();

  await mockHandler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.id, 'cs_test_12345');
  assert.equal(res.body.url, 'https://checkout.stripe.com/c/pay/cs_test_12345');
  assert.equal(capturedParams.line_items[0].price_data.unit_amount, 3600);
  assert.equal(capturedParams.shipping_options[0].shipping_rate_data.fixed_amount.amount, 500);
  assert.equal(capturedParams.success_url, 'https://infil-design.vercel.app/success.html?session_id={CHECKOUT_SESSION_ID}');
  assert.equal(capturedParams.cancel_url, 'https://infil-design.vercel.app/cancel.html');
  assert.equal(capturedParams.customer_email, 'buyer@example.com');
});

test('Handler integration: returns 503 without mock_recommended when STRIPE_SECRET_KEY is missing', async () => {
  const prevKey = process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  try {
    const req = {
      method: 'POST',
      headers: { host: 'infil-design.vercel.app' },
      body: { items: [{ id: 'ld-005', quantity: 1 }] }
    };
    const res = createMockRes();
    await realHandler(req, res);

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.error, 'PAYMENT_UNAVAILABLE');
    assert.equal(res.body.mode, undefined);
  } finally {
    if (prevKey !== undefined) process.env.STRIPE_SECRET_KEY = prevKey;
  }
});

test('Handler integration: rejects tampered request before touching Stripe client', async () => {
  let stripeCalled = false;
  const mockHandler = createCheckoutHandler({
    getStripeSecretKey: () => 'sk_test_mock_key',
    loadProductsFn: makeInStockProducts,
    createStripeClient: () => {
      stripeCalled = true;
      return { checkout: { sessions: { create: async () => ({}) } } };
    }
  });

  const req = {
    method: 'POST',
    headers: { host: 'infil-design.vercel.app' },
    body: { items: [{ id: 'ld-005', price: 100, quantity: 1 }] }
  };
  const res = createMockRes();
  await mockHandler(req, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'UNEXPECTED_ITEM_FIELD');
  assert.equal(stripeCalled, false);
});

test('Handler integration: does not leak raw Stripe error details on 500', async () => {
  const mockHandler = createCheckoutHandler({
    getStripeSecretKey: () => 'sk_test_mock_key',
    loadProductsFn: makeInStockProducts,
    createStripeClient: () => ({
      checkout: {
        sessions: {
          async create() {
            const e = new Error('Sensitive internal stripe details');
            e.raw = { secret: 'should-not-leak' };
            throw e;
          }
        }
      }
    })
  });

  const req = {
    method: 'POST',
    headers: { host: 'infil-design.vercel.app' },
    body: { items: [{ id: 'ld-005', quantity: 1 }] }
  };
  const res = createMockRes();
  await mockHandler(req, res);

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.error, 'STRIPE_ERROR');
  assert.equal(res.body.details, undefined);
  assert.ok(!res.body.message.includes('Sensitive internal'));
});

test('resolveBaseUrl derives safe URL and ignores invalid host header', () => {
  assert.equal(
    resolveBaseUrl({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'infil-design.vercel.app' }),
    'https://infil-design.vercel.app'
  );
  assert.equal(
    resolveBaseUrl({ 'x-forwarded-proto': 'http', host: 'localhost:3000' }),
    'http://localhost:3000'
  );
  assert.equal(
    resolveBaseUrl({ 'x-forwarded-proto': 'javascript', host: 'evil.com/path' }),
    'https://infil-design.vercel.app'
  );
});

test('Problem 3: index.html and js/app.js have no simulator fallback and show error on API failure', async () => {
  const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(process.cwd(), 'js', 'app.js'), 'utf8');

  assert.ok(!indexHtml.includes('id="checkoutModal"'), 'checkoutModal simulator should be removed');
  assert.ok(!indexHtml.includes('id="orderSuccessModal"'), 'orderSuccessModal simulator should be removed');
  assert.ok(indexHtml.includes('id="cartCheckoutError"'), 'cartCheckoutError box should exist');

  assert.ok(!appJs.includes('openCheckoutModal'));
  assert.ok(!appJs.includes('processCheckout'));
  assert.ok(!appJs.includes('showSuccessModal'));

  // Run js/app.js startStripeCheckout in a minimal sandboxed VM to verify runtime behavior
  const elements = {
    btnStartCheckout: { disabled: false, innerHTML: '<span>Stripeで安全に注文決済へ</span>' },
    cartCheckoutError: { textContent: '', style: { display: 'none' } },
    waitlistNoticeBanner: { style: { display: 'flex' } },
    heroWaitlistBtn: { style: { display: 'inline-flex' } }
  };

  let fetchedRequests = [];
  let mockFetchImpl = async (url, opts) => {
    fetchedRequests.push({ url, opts });
    return {
      ok: false,
      status: 400,
      async json() {
        return { error: 'PRODUCT_NOT_AVAILABLE', message: '現在発売準備中のためご購入いただけません。' };
      }
    };
  };

  const sandbox = {
    console: { info() {}, warn() {}, error() {}, log() {} },
    localStorage: {
      _map: new Map(),
      getItem(k) { return this._map.has(k) ? this._map.get(k) : null; },
      setItem(k, v) { this._map.set(k, String(v)); },
      removeItem(k) { this._map.delete(k); }
    },
    document: {
      body: { style: {} },
      addEventListener() {},
      getElementById(id) { return elements[id] || null; },
      querySelector() { return null; },
      querySelectorAll() { return []; }
    },
    window: {
      location: { href: 'https://infil-design.vercel.app/', hash: '', search: '' },
      addEventListener() {}
    },
    URLSearchParams,
    fetch: (url, opts) => mockFetchImpl(url, opts),
    setTimeout,
    alert() { throw new Error('alert should not be called when cartCheckoutError element exists'); }
  };

  vm.createContext(sandbox);
  // Extract class without auto-bootstrapping DOMContentLoaded
  vm.runInContext(appJs + '\n;this.__LittStoreApp = LittStoreApp;', sandbox);

  const app = Object.create(sandbox.__LittStoreApp.prototype);
  app.products = makeInStockProducts();
  app.cart = [{ productId: 'ld-005', quantity: 2 }];
  app.currentUser = null;

  // 1) API 400 error -> sends only id & quantity, displays error box, keeps cart, no redirect
  await app.startStripeCheckout();

  assert.equal(fetchedRequests.length, 1);
  assert.equal(fetchedRequests[0].url, '/api/create-checkout-session');
  const sentPayload = JSON.parse(fetchedRequests[0].opts.body);
  assert.deepEqual(sentPayload.items, [{ id: 'ld-005', quantity: 2 }]);
  assert.equal(sentPayload.items[0].price, undefined);
  assert.equal(sentPayload.items[0].name, undefined);

  assert.equal(elements.cartCheckoutError.style.display, 'block');
  assert.equal(elements.cartCheckoutError.textContent, '現在発売準備中のためご購入いただけません。');
  assert.equal(app.cart.length, 1, 'cart must not be cleared on checkout API error');
  assert.equal(sandbox.window.location.href, 'https://infil-design.vercel.app/');
  assert.equal(elements.btnStartCheckout.disabled, false);

  // 2) Network error -> displays error box, no redirect, keeps cart
  mockFetchImpl = async () => {
    throw new Error('Network offline');
  };
  await app.startStripeCheckout();
  assert.equal(elements.cartCheckoutError.style.display, 'block');
  assert.ok(elements.cartCheckoutError.textContent.includes('決済サーバーへの接続に失敗しました'));
  assert.equal(app.cart.length, 1);
  assert.equal(sandbox.window.location.href, 'https://infil-design.vercel.app/');

  // 3) updateStoreStatusUI hides waitlist banner when products are in stock
  app.updateStoreStatusUI();
  assert.equal(elements.waitlistNoticeBanner.style.display, 'none');
  assert.equal(elements.heroWaitlistBtn.style.display, 'none');

  // 4) updateStoreStatusUI shows waitlist banner when all products are preparing
  app.products = loadProducts();
  app.updateStoreStatusUI();
  assert.equal(elements.waitlistNoticeBanner.style.display, 'flex');
  assert.equal(elements.heroWaitlistBtn.style.display, 'inline-flex');
});
