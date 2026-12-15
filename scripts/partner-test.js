// node scripts/partner-test.js — the "← Back to <partner>" link only ever points at an allow-listed origin.
const assert = require('assert');
const { parseOrigins, partnerLink } = require('../src/utils/partner');

const origins = parseOrigins(' https://feetbitsneakers.com/ , http://localhost:8790');
assert.deepStrictEqual(origins, ['https://feetbitsneakers.com', 'http://localhost:8790']);
assert.deepStrictEqual(partnerLink('https://feetbitsneakers.com/games', 'FeetBit', origins), { url: 'https://feetbitsneakers.com/games', label: 'FeetBit' });
assert.deepStrictEqual(partnerLink('http://localhost:8790/games', '', origins), { url: 'http://localhost:8790/games', label: 'localhost' });
assert.strictEqual(partnerLink('https://evil.example/games', 'FeetBit', origins), null);            // not listed
assert.strictEqual(partnerLink('https://feetbitsneakers.com.evil.example/', 'x', origins), null);   // look-alike host
assert.strictEqual(partnerLink('javascript:alert(1)', 'x', origins), null);
assert.strictEqual(partnerLink('http://feetbitsneakers.com/', 'x', origins), null);                  // https only (except localhost)
assert.strictEqual(partnerLink('not a url', 'x', origins), null);
assert.strictEqual(partnerLink('https://feetbitsneakers.com/', '<script>FeetBit</script>', origins).label, 'scriptFeetBitscript');
assert.strictEqual(partnerLink('https://feetbitsneakers.com/', 'x', []), null);                      // nothing listed: never
console.log('partner back link: all checks passed');
