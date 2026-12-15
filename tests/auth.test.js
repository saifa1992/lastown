const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
function hashPassword(password){const salt=crypto.randomBytes(16);return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(String(password),salt,64).toString('hex')}`;}
function verifyPassword(password,stored){const [,saltHex,hashHex]=String(stored).split('$');const expected=Buffer.from(hashHex,'hex');const actual=crypto.scryptSync(String(password),Buffer.from(saltHex,'hex'),expected.length);return expected.length===actual.length&&crypto.timingSafeEqual(expected,actual);}
test('scrypt password hash verifies correct password',()=>{const h=hashPassword('a-long-test-password');assert.ok(h.startsWith('scrypt$'));assert.equal(verifyPassword('a-long-test-password',h),true);});
test('scrypt password hash rejects incorrect password',()=>{const h=hashPassword('a-long-test-password');assert.equal(verifyPassword('wrong-password',h),false);});
