import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHIPPING_FEE_JPY = 500;
export const FREE_SHIPPING_THRESHOLD_JPY = 10000;
export const MAX_QUANTITY_PER_ITEM = 20;
export const MAX_TOTAL_QUANTITY = 50;
export const MAX_LINE_ITEMS = 20;

const ALLOWED_ITEM_KEYS = new Set(['id', 'quantity']);
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class CheckoutValidationError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = 'CheckoutValidationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Load canonical product catalog from js/products.json (single source of truth).
 */
export function loadProducts(productsFilePath) {
  const candidates = productsFilePath
    ? [productsFilePath]
    : [
        path.join(process.cwd(), 'js', 'products.json'),
        fileURLToPath(new URL('../js/products.json', import.meta.url))
      ];

  const resolvedPath = candidates.find(candidate => fs.existsSync(candidate));
  if (!resolvedPath) {
    throw new CheckoutValidationError(
      500,
      'PRODUCT_CATALOG_NOT_FOUND',
      '商品マスターデータの読み込みに失敗しました。'
    );
  }

  const raw = fs.readFileSync(resolvedPath, 'utf8');
  const parsed = JSON.parse(raw);

  if (!Array.isArray(parsed)) {
    throw new CheckoutValidationError(
      500,
      'INVALID_PRODUCT_CATALOG',
      '商品マスターデータの読み込みに失敗しました。'
    );
  }

  return parsed;
}

/**
 * Calculate shipping fee in JPY based on server-side subtotal.
 */
export function calculateShippingAmount(subtotalJpy) {
  if (!Number.isInteger(subtotalJpy) || subtotalJpy <= 0) {
    return 0;
  }
  return subtotalJpy >= FREE_SHIPPING_THRESHOLD_JPY ? 0 : SHIPPING_FEE_JPY;
}

/**
 * Validate client checkout payload and build Stripe Checkout Session creation params
 * exclusively using server-side product names, prices, stock, and shipping rules.
 */
export function buildCheckoutSessionParams({ body, products, origin }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new CheckoutValidationError(
      400,
      'INVALID_REQUEST',
      'リクエスト形式が正しくありません。'
    );
  }

  const { items, customerEmail, promotionCode } = body;

  if (!Array.isArray(items) || items.length === 0) {
    throw new CheckoutValidationError(
      400,
      'EMPTY_CART',
      'カートに商品が入っていません。'
    );
  }

  if (items.length > MAX_LINE_ITEMS) {
    throw new CheckoutValidationError(
      400,
      'TOO_MANY_ITEMS',
      '一度にご注文いただける商品点数の上限を超えています。'
    );
  }

  let validatedEmail;
  if (customerEmail !== undefined && customerEmail !== null && customerEmail !== '') {
    if (typeof customerEmail !== 'string' || !EMAIL_REGEX.test(customerEmail.trim())) {
      throw new CheckoutValidationError(
        400,
        'INVALID_EMAIL',
        'メールアドレスの形式が正しくありません。'
      );
    }
    validatedEmail = customerEmail.trim();
  }

  const productMap = new Map();
  for (const product of products) {
    if (product && typeof product.id === 'string') {
      productMap.set(product.id, product);
    }
  }

  // Validate each item strictly (accept only id & quantity) and merge duplicate IDs
  const aggregatedQuantities = new Map();
  let totalQuantity = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new CheckoutValidationError(
        400,
        'INVALID_ITEM',
        '商品データの形式が正しくありません。'
      );
    }

    const keys = Object.keys(item);
    for (const key of keys) {
      if (!ALLOWED_ITEM_KEYS.has(key)) {
        throw new CheckoutValidationError(
          400,
          'UNEXPECTED_ITEM_FIELD',
          '商品IDと数量以外の項目は指定できません。ページを再読み込みしてお試しください。'
        );
      }
    }

    if (typeof item.id !== 'string' || item.id.trim() === '') {
      throw new CheckoutValidationError(
        400,
        'INVALID_PRODUCT_ID',
        '商品IDが正しく指定されていません。'
      );
    }

    if (
      typeof item.quantity !== 'number' ||
      !Number.isInteger(item.quantity) ||
      item.quantity <= 0 ||
      item.quantity > MAX_QUANTITY_PER_ITEM
    ) {
      throw new CheckoutValidationError(
        400,
        'INVALID_QUANTITY',
        `数量は1〜${MAX_QUANTITY_PER_ITEM}の整数で指定してください。`
      );
    }

    const id = item.id.trim();
    const nextQty = (aggregatedQuantities.get(id) || 0) + item.quantity;

    if (nextQty > MAX_QUANTITY_PER_ITEM) {
      throw new CheckoutValidationError(
        400,
        'QUANTITY_LIMIT_EXCEEDED',
        `1商品あたりのご注文上限（${MAX_QUANTITY_PER_ITEM}点）を超えています。`
      );
    }

    totalQuantity += item.quantity;
    if (totalQuantity > MAX_TOTAL_QUANTITY) {
      throw new CheckoutValidationError(
        400,
        'TOTAL_QUANTITY_LIMIT_EXCEEDED',
        `1回のご注文の合計上限（${MAX_TOTAL_QUANTITY}点）を超えています。`
      );
    }

    aggregatedQuantities.set(id, nextQty);
  }

  const lineItems = [];
  const orderItemSummaries = [];
  let subtotal = 0;

  for (const [productId, quantity] of aggregatedQuantities.entries()) {
    const product = productMap.get(productId);
    if (!product) {
      throw new CheckoutValidationError(
        400,
        'UNKNOWN_PRODUCT',
        '指定された商品が見つかりません。'
      );
    }

    const isPreparing = product.status === 'preparing' || product.isPreparing === true;
    if (isPreparing || product.status !== 'in_stock') {
      throw new CheckoutValidationError(
        400,
        'PRODUCT_NOT_AVAILABLE',
        `「${product.name}」は現在発売準備中（販売停止中）のためご購入いただけません。`
      );
    }

    if (!Number.isInteger(product.stock) || product.stock <= 0) {
      throw new CheckoutValidationError(
        400,
        'OUT_OF_STOCK',
        `「${product.name}」は現在在庫切れのためご購入いただけません。`
      );
    }

    if (quantity > product.stock) {
      throw new CheckoutValidationError(
        400,
        'INSUFFICIENT_STOCK',
        `「${product.name}」の現在庫は残り${product.stock}点です。数量を調整してください。`
      );
    }

    if (!Number.isInteger(product.price) || product.price <= 0) {
      throw new CheckoutValidationError(
        500,
        'INVALID_PRODUCT_PRICE',
        '商品価格の設定に不備があります。管理者へお問い合わせください。'
      );
    }

    const description = (product.subtitle || product.categoryName || 'INFILL 3Dプリント製品').replace(/<br\s*\/?>/gi, ' ');
    subtotal += product.price * quantity;
    orderItemSummaries.push(`${product.id}:${quantity}`);

    lineItems.push({
      price_data: {
        currency: 'jpy',
        product_data: {
          name: product.name,
          description,
          metadata: {
            product_id: product.id
          }
        },
        unit_amount: product.price
      },
      quantity
    });
  }

  const shippingAmount = calculateShippingAmount(subtotal);
  const shippingOptions = [
    {
      shipping_rate_data: {
        type: 'fixed_amount',
        fixed_amount: {
          amount: shippingAmount,
          currency: 'jpy'
        },
        display_name:
          shippingAmount === 0
            ? '送料無料（¥10,000以上のご注文）'
            : '全国一律送料',
        delivery_estimate: {
          maximum: {
            unit: 'business_day',
            value: 7
          }
        }
      }
    }
  ];

  const sessionParams = {
    mode: 'payment',
    locale: 'ja',
    adaptive_pricing: { enabled: false },
    line_items: lineItems,
    shipping_options: shippingOptions,
    shipping_address_collection: {
      allowed_countries: ['JP']
    },
    phone_number_collection: {
      enabled: true
    },
    wallet_options: {
      link: { display: 'never' }
    },
    billing_address_collection: 'auto',
    metadata: {
      order_items: orderItemSummaries.join(','),
      subtotal_jpy: String(subtotal),
      shipping_jpy: String(shippingAmount)
    },
    success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/cancel.html`
  };

  if (validatedEmail) {
    sessionParams.customer_email = validatedEmail;
  }

  let validatedPromotionCode;
  if (promotionCode !== undefined && promotionCode !== null && promotionCode !== '') {
    if (typeof promotionCode !== 'string' || promotionCode.trim().length > 64) {
      throw new CheckoutValidationError(400, 'INVALID_COUPON', 'クーポンコードが正しくありません。');
    }
    validatedPromotionCode = promotionCode.trim();
  }

  return {
    sessionParams,
    promotionCode: validatedPromotionCode,
    summary: {
      subtotal,
      shippingAmount,
      total: subtotal + shippingAmount,
      totalQuantity
    }
  };
}

/**
 * Derive safe return base URL from trusted host headers (prevents Origin header spoofing).
 */
export function resolveBaseUrl(headers = {}) {
  const rawProto = String(headers['x-forwarded-proto'] || 'https').split(',')[0].trim().toLowerCase();
  const protocol = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
  const rawHost = String(headers['x-forwarded-host'] || headers.host || 'infil-design.vercel.app')
    .split(',')[0]
    .trim();
  const host = /^[a-zA-Z0-9.-]+(:\d+)?$/.test(rawHost) ? rawHost : 'infil-design.vercel.app';
  return `${protocol}://${host}`;
}

/**
 * Create Vercel Serverless Function handler for Stripe Checkout Session generation.
 */
export function createCheckoutHandler({
  createStripeClient,
  loadProductsFn = loadProducts,
  getStripeSecretKey = () => process.env.STRIPE_SECRET_KEY
}) {
  return async function handler(req, res) {
    // CORS Headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      return res.status(200).end();
    }

    if (req.method !== 'POST') {
      return res.status(405).json({
        error: 'METHOD_NOT_ALLOWED',
        message: 'Method not allowed. Use POST.'
      });
    }

    const stripeSecretKey = getStripeSecretKey();
    if (!stripeSecretKey) {
      console.error('STRIPE_SECRET_KEY is not configured in environment variables.');
      return res.status(503).json({
        error: 'PAYMENT_UNAVAILABLE',
        message: '現在オンライン決済の準備中です。しばらく時間をおいて再度お試しください。'
      });
    }

    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        return res.status(400).json({
          error: 'INVALID_JSON',
          message: 'リクエストデータの形式が正しくありません。'
        });
      }
    }

    try {
      const products = loadProductsFn();
      const origin = resolveBaseUrl(req.headers);
      const { sessionParams, promotionCode } = buildCheckoutSessionParams({
        body,
        products,
        origin
      });

      const stripe = createStripeClient(stripeSecretKey);
      if (promotionCode) {
        const found = await stripe.promotionCodes.list({ code: promotionCode, active: true, limit: 1 });
        const promo = found && found.data && found.data[0];
        if (!promo) {
          return res.status(400).json({
            error: 'INVALID_COUPON',
            message: 'クーポンコードが正しくありません。ご確認のうえ再度お試しください。'
          });
        }
        sessionParams.discounts = [{ promotion_code: promo.id }];
      }
      const session = await stripe.checkout.sessions.create(sessionParams);

      return res.status(200).json({
        id: session.id,
        url: session.url
      });
    } catch (err) {
      if (err instanceof CheckoutValidationError) {
        return res.status(err.statusCode).json({
          error: err.code,
          message: err.message
        });
      }

      console.error('Server error creating checkout session:', err);
      return res.status(500).json({
        error: 'STRIPE_ERROR',
        message: '決済セッションの作成中にエラーが発生しました。時間をおいて再度お試しください。'
      });
    }
  };
}
