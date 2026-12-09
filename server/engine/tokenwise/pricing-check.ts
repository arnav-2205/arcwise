// `npm run pricing:check`: exits non-zero when any price is stale (older than 30 days) or was never verified
// against an official page. It does not fetch anything itself; re-read the cited source and update pricing.json.
import { pricingStatus, REGISTRY, stalePrices, unverifiedPrices } from './pricing';

const stale = stalePrices();
const unverified = unverifiedPrices();
const status = pricingStatus();

console.log(
  `${REGISTRY.models.length} entries; ${status.verifiedCount} verified, ${status.unverifiedCount} unverified; oldest verification ${status.asOf}.`,
);
if (stale.length) {
  console.log(`${stale.length} entries are older than 30 days. Re-check them at their source:`);
  for (const s of stale) console.log('  - ' + s);
}
if (unverified.length) {
  console.log(`${unverified.length} entries were never confirmed against an official page:`);
  for (const id of unverified) console.log('  - ' + id);
}
if (stale.length || unverified.length) process.exitCode = 1;
else console.log('All price entries are verified and recent.');
