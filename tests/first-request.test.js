import assert from "node:assert/strict";
import { it } from "node:test";

import { createIndexes } from "../lib/storage/indexes.js";
import DonationEndpoint from "../index.js";

// Indiekit only sets application.collections when the first request arrives,
// which is after the indexes are created
it("creates its indexes before Indiekit has had a request", async () => {
  const created = [];
  const collection = { createIndex: async (key) => created.push(Object.keys(key)[0]) };
  const Indiekit = {
    config: { application: {}, publication: {} },
    collections: new Map([["donations", collection], ["campaignsCache", collection], ["donationMeta", collection]]),
    addCollection() {},
    addEndpoint() {},
  };
  const endpoint = new DonationEndpoint();
  endpoint.init(Indiekit);
  await createIndexes(Indiekit);
  endpoint.destroy();
  assert.ok(created.includes("stripe_id"), "a donation could be recorded twice");
});
