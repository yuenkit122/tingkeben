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
