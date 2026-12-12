// Maps a printed part to its file in the bin collection used as the reference:
// "Ultimate Gridfinity Bins Collection + Parametric" by ABDELat on MakerWorld.
//
// The collection has one print profile per footprint and tab variant, named
// "all WWxDD no-tab | with-tab | left-tab | right-tab". WW is the side that
// carries the tab. Each profile has 13 plates, one per height: plate 1 is H0
// (a lid), plate h + 1 is "H<h> - <7h + 3.55>mm" up to H12.
//
// To use a different collection, replace this file: the rest of the app only
// calls referenceFor().

export const REFERENCE = {
  name: 'Ultimate Gridfinity Bins Collection',
  author: 'ABDELat',
  url: 'https://makerworld.com/en/models/47599-ultimate-gridfinity-bins-collection-parametric',
  maxHeightU: 12,
};

// Profile ids as listed on the model page (read 2026-12-11). They only make
// the link jump straight to the right profile; the names work without them.
const PROFILE_IDS = {
  'no-tab':
    '01x01=49320 01x02=49322 01x03=49324 01x04=49327 01x05=49328 01x06=49329 ' +
    '02x01=49332 02x02=49338 02x03=49334 02x04=49335 02x05=49339 02x06=49342 ' +
    '03x01=49345 03x02=49347 03x03=49350 03x04=49352 03x05=49356 03x06=49357 ' +
    '04x01=49358 04x02=49362 04x03=49364 04x04=49381 04x05=49384 04x06=49386 ' +
    '05x01=49410 05x02=49413 05x03=49418 05x04=49423 05x05=49427 05x06=49429 ' +
    '06x01=49434 06x02=49435 06x03=49439 06x04=49441 06x05=49445',
  'with-tab': '01x01=49450 01x02=49454 01x03=49455 01x04=49460 01x05=49461 01x06=49463',
  'left-tab':
    '02x01=49717 02x02=49718 02x03=49719 02x04=49722 02x05=49723 02x06=49763 ' +
    '03x01=49765 03x02=49770 03x03=49772 03x04=49774 03x05=49775 03x06=49776 ' +
    '04x01=49778 04x02=49780 04x03=49782 04x04=49783 04x05=49786 04x06=49788 ' +
    '05x01=49790 05x02=49791 05x03=49793 05x04=49794 05x05=49795 05x06=49798 ' +
    '06x01=49799 06x02=49800 06x03=49801 06x04=49805 06x05=49807',
  'right-tab':
    '02x01=49466 02x02=49468 02x03=49469 02x04=49472 02x05=49474 02x06=49476 ' +
    '03x01=49660 03x02=49662 03x03=49663 03x04=49664 03x05=49665 03x06=49676 ' +
    '04x01=49677 04x02=49680 04x03=49681 04x04=49684 04x05=49688 04x06=49691 ' +
    '05x01=49692 05x02=49696 05x03=49697 05x04=49699 05x05=49702 05x06=49703 ' +
    '06x01=49704 06x02=49706 06x03=49709 06x04=49710 06x05=49713',
};

// The 4x4 left-tab profile is titled "all 04x05 left-tab" on MakerWorld (there
// are two with that title; the lighter one, 1.67 kg for all plates, is the 4x4).
const LISTED_AS = { 'all 04x04 left-tab': 'all 04x05 left-tab (the lighter of the two)' };

const VARIANTS = { none: 'no-tab', full: 'with-tab', left: 'left-tab', right: 'right-tab' };

const ids = new Map();
for (const [variant, list] of Object.entries(PROFILE_IDS)) {
  for (const entry of list.split(' ')) {
    const [size, id] = entry.split('=');
    ids.set(`all ${size} ${variant}`, Number(id));
  }
}

const two = (n) => String(n).padStart(2, '0');

/** Every print profile in the collection: [{ w, d, tab, name, url }], tab as in partOf(). */
export function referenceProfiles() {
  const tabs = Object.fromEntries(Object.entries(VARIANTS).map(([tab, variant]) => [variant, tab]));
  return [...ids].map(([profile, id]) => {
    const [, size, variant] = profile.split(' ');
    return {
      w: Number(size.slice(0, 2)), d: Number(size.slice(3)), tab: tabs[variant],
      name: `${size} ${variant}`, url: `${REFERENCE.url}#profileId-${id}`,
    };
  });
}

/**
 * The profile and plate to print for a part { w, d, h, tab } as produced by
 * partOf() in printlist.js (tab is 'none', 'full', 'left' or 'right').
 * Returns { profile, listedAs, plate, plateName, url } or { missing: reason }.
 */
export function referenceFor(part) {
  if (part.w === 6 && part.d === 6) {
    return { missing: 'No print profile for 6 × 6 (too big for one plate); the raw 3MF is on the model page' };
  }
  if (part.h > REFERENCE.maxHeightU) {
    return { missing: `The collection stops at ${REFERENCE.maxHeightU}u; use Customize on the model page` };
  }
  const profile = `all ${two(part.w)}x${two(part.d)} ${VARIANTS[part.tab] || VARIANTS.none}`;
  if (!ids.has(profile)) return { missing: 'Not in the collection; use Customize on the model page' };
  return {
    profile,
    listedAs: LISTED_AS[profile] || profile,
    plate: part.h + 1,
    plateName: `H${part.h} - ${(part.h * 7 + 3.55).toFixed(2).replace('.', ',')}mm`,
    url: `${REFERENCE.url}#profileId-${ids.get(profile)}`,
  };
}
