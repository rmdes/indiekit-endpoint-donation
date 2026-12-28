import path from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";
import rateLimit from "express-rate-limit";

import { dashboardController } from "./lib/controllers/dashboard.js";
import { donationsController } from "./lib/controllers/donations.js";
import { campaignsController } from "./lib/controllers/campaigns.js";
import { manualController } from "./lib/controllers/manual.js";
import { syncController } from "./lib/controllers/sync.js";
import { consentController } from "./lib/controllers/consent.js";
import { webhookController } from "./lib/controllers/webhook.js";
import { statsController } from "./lib/controllers/stats.js";
import { DONATION_BLOCKS } from "./lib/blocks.js";

import { createIndexes } from "./lib/storage/indexes.js";
import { startStripeSync, stopStripeSync } from "./lib/sync/scheduler.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const defaults = {
  mountPath: "/donation",
  // Hourly background sync of Stripe Products → campaigns cache.
  syncInterval: 3600000,
  // Site directory for rebuild trigger (file touch).
  siteDir: process.env.INDIEKIT_DONATION_SITE_DIR ?? "/app/data/eleventy-site",
  rebuildTrigger: process.env.INDIEKIT_DONATION_REBUILD_TRIGGER
    ?? "/app/data/eleventy-site/.rebuild-trigger",
  currency: process.env.INDIEKIT_DONATION_CURRENCY ?? "EUR",
  // Stripe credentials from env. Required at runtime; checked on init.
  stripeSecretKey: process.env.STRIPE_SECRET_KEY,
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
};

export default class DonationEndpoint {
  name = "Donation endpoint";

  constructor(options = {}) {
    this.options = { ...defaults, ...options };
    this.mountPath = this.options.mountPath;
  }

  get localesDirectory() {
    return path.join(__dirname, "locales");
  }

  get viewsDirectory() {
    return path.join(__dirname, "views");
  }

  // Adds "Dons" to the admin sidebar.
  get navigationItems() {
    return {
      href: this.options.mountPath,
      text: "donation.title",
      requiresDatabase: true,
    };
  }

  // Adds a quick-action tile on the indiekit dashboard.
  get shortcutItems() {
    return {
      url: path.join(this.options.mountPath, "manual"),
      name: "donation.manual.action",
      iconName: "createPost",
      requiresDatabase: true,
    };
  }

  // Authenticated admin routes — wrapped by indiekit's session middleware.
  get routes() {
    const router = express.Router();

    router.get("/", dashboardController.get);

    router.get("/donations", donationsController.list);
    router.get("/donations/:id", donationsController.detail);
    router.post("/donations/:id/edit", donationsController.update);
    router.post("/donations/:id/consent", consentController.toggle);
    router.post("/donations/:id/delete", donationsController.remove);

    router.get("/campaigns", campaignsController.list);
    router.get("/campaigns/:id", campaignsController.detail);
    router.post("/campaigns/:id/edit", campaignsController.update);

    router.get("/manual", manualController.form);
    router.post("/manual", manualController.create);

    router.post("/sync", syncController.runOnce);
    router.post("/rebuild", syncController.triggerRebuild);

    return router;
  }

  // Public routes — Stripe webhook + sanitized stats JSON. Admin surfaces
  // (donations, campaigns, manual entry) stay under the protected `routes`
  // getter above.
  //
  // Rate-limit the webhook endpoint to bound damage from a misbehaving
  // upstream OR a forged-but-unsigned flood. Stripe typically sends one
  // event at a time with exponential backoff on failure — 60/min/IP is
  // well above legitimate traffic and well below "abuse" threshold.
  //
  // stats.json is public BY DESIGN (site-builder spec: the donation-campaign
  // block fetches it client-side; the build-time _data/donations.js MongoDB
  // read is gone under one-neutral-theme). The controller sanitizes: hidden
  // campaigns filtered, donor PII gated on consent_public, 60s Cache-Control.
  // Rate-limited because each hit runs MongoDB aggregations.
  get routesPublic() {
    const router = express.Router();

    // validate.trustProxy: false — indiekit core does app.enable("trust proxy")
    // (permissive), which express-rate-limit warns about on EVERY request.
    // Topology reviewed 2026-07-24: Cloudron's platform proxy OVERWRITES
    // client-supplied X-Forwarded-For and the app-local nginx only appends,
    // so req.ip is the genuine client IP and per-IP keying works. Silencing
    // the known-safe warning, not the check that matters.
    const limiterOptions = {
      windowMs: 60 * 1000,        // 1 minute window
      max: 60,                    // 60 requests per IP per window
      message: { error: "rate_limited" },
      standardHeaders: true,
      legacyHeaders: false,
      validate: { trustProxy: false },
    };
    const webhookLimiter = rateLimit(limiterOptions);
    const statsLimiter = rateLimit(limiterOptions);

    router.post(
      "/webhook",
      webhookLimiter,
      express.raw({ type: "application/json" }),
      webhookController.receive,
    );

    router.get("/stats.json", statsLimiter, statsController.json);
    router.get("/stats/:campaignId.json", statsLimiter, statsController.byCampaign);

    return router;
  }

  // v2 block contract — consumed by site-config's scanPlugins; the block is
  // in a site's catalog only when this plugin is loaded (catalog = the gate).
  get blocks() {
    return DONATION_BLOCKS;
  }

  init(Indiekit) {
    Indiekit.addEndpoint(this);

    // Indiekit sets this at each request, but background work can start before
    // the first one
    Indiekit.config.application.collections = Indiekit.collections;

    Indiekit.addCollection("donations");
    Indiekit.addCollection("campaignsCache");
    Indiekit.addCollection("donationMeta");

    // Make config + DB accessor available to controllers via application locals.
    Indiekit.config.application.donationConfig = this.options;
    Indiekit.config.application.donationEndpoint = this.mountPath;
    Indiekit.config.application.getDonationDb = () => Indiekit.database;

    // Background Stripe Product sync — only starts after Mongo is connected.
    if (Indiekit.config.application.mongodbUrl && this.options.stripeSecretKey) {
      createIndexes(Indiekit)
        .then(() => startStripeSync(Indiekit, this.options))
        .catch((error) => {
          console.error("[Donation] Stripe sync failed to start:", error.message);
        });
    } else if (!this.options.stripeSecretKey) {
      console.warn(
        "[Donation] STRIPE_SECRET_KEY not set — admin UI will load but " +
        "campaigns sync and webhook verification are disabled.",
      );
    }
  }

  destroy() {
    stopStripeSync();
  }
}
