'use strict';

/** 极简测试脚手架：不引第三方依赖，避免为一个 assert 装一整套框架 */

let pass = 0;
let fail = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    fail += 1;
    failures.push({ name, message: err.message });
    console.log(`  FAIL  ${name}`);
    console.log(`        ${err.message}`);
  }
}

function summary() {
  console.log('');
  console.log(`  ${pass} passed, ${fail} failed`);
  if (fail > 0) {
    process.exitCode = 1;
  }
  return { pass, fail };
}

module.exports = { test, summary };
