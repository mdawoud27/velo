import { Module } from '@nestjs/common';
import { BillingService } from './billing.service';
import { BillingController } from './billing.controller';
import Stripe from 'stripe';
import { ConfigService } from '@nestjs/config';
import { STRIPE_CLIENT } from './constants';

// Keep a Stripe request and its retry policy within a bounded duration.
export const STRIPE_REQUEST_TIMEOUT_MS = 15_000;

export function createStripeClient(config: ConfigService): Stripe {
  return new Stripe(config.getOrThrow('STRIPE_SECRET_KEY'), {
    apiVersion: '2026-08-26.dahlia',
    typescript: true,
    timeout: STRIPE_REQUEST_TIMEOUT_MS,
    maxNetworkRetries: 0,
  });
}

@Module({
  controllers: [BillingController],
  providers: [
    BillingService,
    {
      provide: STRIPE_CLIENT,
      useFactory: createStripeClient,
      inject: [ConfigService],
    },
  ],
  exports: [BillingService],
})
export class BillingModule {}
