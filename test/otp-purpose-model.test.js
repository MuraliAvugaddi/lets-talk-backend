// The OtpCode model must accept every purpose the OTP controller uses
// (a missing one = "Server Error" on the code screen, e.g. trainer/admin login).
const test = require("node:test");
const assert = require("node:assert");
const OtpCode = require("../Models/otpCode");

for (const purpose of ["signup", "reset", "change", "login"]) {
  test(`OtpCode accepts purpose "${purpose}"`, () => {
    const doc = new OtpCode({ phone: "9876543210", purpose, codeHash: "x", expiresAt: new Date() });
    const err = doc.validateSync();
    assert.ok(!err || !err.errors.purpose, `purpose ${purpose} rejected`);
  });
}
