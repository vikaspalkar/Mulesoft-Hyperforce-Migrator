'use strict';
/**
 * The MuleSoft control planes people connect to, for the dropdown on the Connect page. This is the ONE place a region is named: the UI, the
 * README and every message say "the Hyperforce region" and let the person pick theirs from the list this feeds. A region that is not here yet is
 * typed in with "Other / custom URL", so a new one needs no code change; add it here when MuleSoft publishes it.
 *
 * Source: the MuleSoft Hyperforce page (https://docs.mulesoft.com/hyperforce/, read 2026-11-23). Hosts only: the https address is built from them.
 * `side` is the side of the Connect page the entry is offered on: the source (a US or EU cloud org) or the target (a Hyperforce region).
 */
const REGIONS = [
  { id: 'us', label: 'US cloud', host: 'anypoint.mulesoft.com', side: 'source' },
  { id: 'eu', label: 'EU cloud', host: 'eu1.anypoint.mulesoft.com', side: 'source' },
  { id: 'ca', label: 'Canada', host: 'ca1.platform.mulesoft.com', side: 'target' },
  { id: 'gb', label: 'United Kingdom', host: 'gb1.platform.mulesoft.com', side: 'target' }, // "gb1", not "uk"
  { id: 'jp', label: 'Japan', host: 'jp1.platform.mulesoft.com', side: 'target' },
  { id: 'in', label: 'India', host: 'in1.platform.mulesoft.com', side: 'target' },
  { id: 'au', label: 'Australia', host: 'au1.platform.mulesoft.com', side: 'target' },
  { id: 'gov', label: 'Government Cloud Plus', host: 'gprod1.platform.mulesoft.com', side: 'target' },
];

/** What the page needs for one side: [{ id, label, url }]. */
const regionsFor = (side) => REGIONS.filter((r) => r.side === side).map((r) => ({ id: r.id, label: r.label, url: `https://${r.host}` }));

module.exports = { REGIONS, regionsFor };
