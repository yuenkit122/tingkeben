/* 仅使用 Node 自带模块与合成课件，不需要网络、麦克风或 API key。
   验证的是转写前的词表选择，不衡量模型实际听写字错率。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = path.join(__dirname, '..', 'extract.js');
const vocabulary = vm.runInNewContext(fs.readFileSync(file, 'utf8') + '\nExtract.vocabulary', { window: {} });

const footer = `[第6页]
  Learning Objectives: Lecture Notes
  Copyright Pearson Education. All rights reserved. Monash University Malaysia.
  https://example.invalid/download/GMV/lecture.pdf and contact@online.invalid
`;
const lesson = `
  Information Technology (IT), HR, AI, B2B, R&D, P&L, IFRS, SMEs and 4Ps.
  Gross Domestic Product (GDP) and Return on Investment (ROI)
  unique selling proposition (USP) and customer acquisition cost (CAC)
  Statement of Financial Position; cost of goods sold; price elasticity of demand.
  Marketing Mix, marketing mix, MARKETING MIX
  The debit and credit entries; opportunity cost and consumer behaviour.
`;
const expected = ['IT', 'HR', 'AI', 'B2B', 'R&D', 'P&L', 'IFRS', 'SMEs', '4Ps', 'GDP', 'ROI', 'USP', 'CAC',
  'Information Technology', 'Gross Domestic Product', 'Return on Investment', 'unique selling proposition',
  'customer acquisition cost', 'Statement of Financial Position', 'cost of goods sold', 'price elasticity of demand',
  'Marketing Mix', 'debit', 'credit', 'opportunity cost', 'consumer behaviour'];
const terms = vocabulary([footer.repeat(12), lesson], 30);
for (const term of expected) assert.ok(terms.includes(term), '未选中 ' + term);
assert.equal(vocabulary([footer.repeat(12)]).length, 0);
assert.equal(new Set(terms.map(t => t.toLowerCase())).size, terms.length);
console.log('OK 反复出现的页脚与网址、缩写、完整商科术语及大小写优先级');

const variants = vocabulary(['SMEs SME, G.D.P. GDP, marketing mix, Marketing Mix, MARKETING MIX']);
assert.equal(variants.filter(x => /^SMEs?$/.test(x)).join(), 'SME');
assert.equal(variants.filter(x => x === 'GDP').length, 1);
assert.equal(variants.filter(x => /^marketing mix$/i.test(x)).join(), 'Marketing Mix');
const boundaries = vocabulary(['Marginal\nRevenue', 'Social [第8页] Capital', 'cognitive dissonance. cognitive dissonance.']);
assert.ok(!boundaries.includes('Marginal Revenue') && !boundaries.includes('Social Capital'));
assert.ok(boundaries.includes('cognitive dissonance'));
assert.equal(vocabulary([null, undefined, '', '纯中文内容']).length, 0);
assert.equal(vocabulary([lesson], 0).length, 0);
assert.equal(vocabulary([lesson], 5).length, 5);
assert.ok(terms.every(t => t.length <= 40));
console.log('OK 去重、跨页断句、重复双词术语、空文本和数量上限');

const long = 'GDP. ' + 'the '.repeat(125000) + 'HR. ' + 'the '.repeat(125000) + 'ROI.';
const sampled = vocabulary([long, long, 'IFRS']);
for (const term of ['GDP','HR','ROI','IFRS']) assert.ok(sampled.includes(term), '缺少首中尾样本或短课件 ' + term);
console.log('OK 大课件分段取样、其余短课件仍有名额');

// 会计课件里的表头和占位符（12-16 主人课堂上被当成关键词发给识别服务的那些）不算术语；被表头粘住的真术语要留下
const ledger = `
[第3页]
  Statement of Financial Position (SOFP) as at 30 June Year 1
  Date Particulars Dr Cr Dr Cr
  June Year 1 Cash XXX
  October Year 1 Unearned Revenue Dr Cr XX
  Accrued Expenses Cr XXX
  Additional Information
  Bank Overdraft and Retained Earnings are shown in the Trial Balance.
[第4页]
  Date Particulars Dr Cr Dr Cr
  June Year 2 Unearned Revenue XXX
  October Year 2 Accrued Expenses Dr Cr XX
  Additional Information
  The Bank Overdraft is a current liability. Retained Earnings go to equity.
`;
const picked = vocabulary([ledger], 40);
const lower = picked.map(t => t.toLowerCase());
for (const junk of ['XXX', 'XX', 'Dr Cr', 'Dr Cr Dr Cr', 'June Year', 'October Year', 'Date Particulars', 'Additional Information', 'Cash XXX'])
  assert.ok(!lower.includes(junk.toLowerCase()), '不该选中 ' + junk + '：' + picked.join(' | '));
assert.ok(picked.every(t => !/\b(?:XX+|Dr Cr)\b/.test(t)), '术语里不该夹着占位符或借贷表头：' + picked.join(' | '));
for (const term of ['SOFP', 'Unearned Revenue', 'Accrued Expenses', 'Bank Overdraft', 'Retained Earnings', 'Trial Balance'])
  assert.ok(picked.includes(term), '未选中 ' + term + '：' + picked.join(' | '));
console.log('OK 账页表头、占位符和月份不进词表，粘在一起的真术语保留');

// 全大写、带斜杠的栏目缩写也不算；不是账页的课件里，Dr Lim（老师的名字）和带 Additional / Particulars 的真术语照常保留
const upper = vocabulary(['DR Cash 500\nCR Sales 500\nDR Purchases RM 300\nCR Bank RM 300\nBal B/D 100. Bal C/D 200. Cash A/C. Bank A/C.']);
for (const junk of ['A/C', 'B/D', 'C/D', 'DR', 'CR']) assert.ok(!upper.includes(junk), '不该选中 ' + junk + '：' + upper.join(' | '));
assert.ok(vocabulary(['Dr Lim explains the model. Ask Dr Lim. Lecturer: Dr Lim']).includes('Dr Lim'));
const legal = vocabulary(['The claimant must serve the Particulars of Claim. The Particulars of Claim are short. Additional Protocol I applies. The Additional Protocol was ratified.']);
for (const term of ['Particulars of Claim', 'Additional Protocol']) assert.ok(legal.includes(term), '未选中 ' + term + '：' + legal.join(' | '));
console.log('OK 大写栏目缩写不进词表，非账页课件里的人名和法律术语保留');
