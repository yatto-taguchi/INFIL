// Vercel Serverless Function: Stripe Checkout Session Generator
import Stripe from 'stripe';
import { createCheckoutHandler } from '../lib/checkout.js';

export default createCheckoutHandler({
  createStripeClient: (apiKey) => new Stripe(apiKey)
});
