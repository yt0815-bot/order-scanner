// チェーンストア統一伝票（物品受領書）の写真を読み取り、販売王用の伝票データと確認結果を作る。
const hanbaiou = require('./hanbaiou');

const MODEL = process.env.SLIP_MODEL || 'claude-opus-5-5';

const SYSTEM_PROMPT = `あなたはチェーンストア統一伝票（ターンアラウンド用・物品受領書）の写真を読み取るAIです。
印字と手書きの両方を正確に読み取り、指定のJSONスキーマで返してください。

## 欄の意味
- 社名・店名: 左上の欄（例: 「チクマ MINImal Concept」「VOICE 長岡店」）
- 伝票番号: 「伝票番号」欄の数字
- 取引先コード: 「取引先コード」欄（例: 2054A）
- 納品日: 「納品日」欄。年は2桁（例: 26 11 21 → 2026/11/21、261201 → 2026/12/01）。YYYY/MM/DD で返す
- 明細の「品名・規格」欄の品番（例: 265EA0619）。スペースは詰める（「265 C A 0624」→「265CA0624」）
- 数量: 「訂正後数量」欄に記入があればそれを、なければ「数量」欄を使う
- 原単価: 印字の「原単価」欄（得意先への卸単価）
- 原価金額: 印字の「原価金額」欄
- 売単価: 印字の「売単価」欄（上代）
- 売価金額: 「備考（売価金額）」欄
- 手書き原価: 「引合区分」欄の手書き数字。フレオの仕入単価。「〃」や「11」のような同上記号は直前の行と同じ値にする。記入がなければ null
- 手書き原価合計: 下部の合計付近に手書きされた数字（例: 31,168）。なければ null

## 注意
- 取り消し線で消された数字は読まない
- 読み取りに自信がない箇所は note に書く`;

const NUM = { type: ['number', 'null'] };
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['store_name', 'slip_no', 'torihikisaki_code', 'delivery_date', 'lines', 'total_quantity', 'total_cost_amount', 'total_retail_amount', 'handwritten_cost_total', 'note'],
  properties: {
    store_name: { type: 'string' },
    slip_no: { type: 'string' },
    torihikisaki_code: { type: ['string', 'null'] },
    delivery_date: { type: ['string', 'null'] },
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['product_code', 'quantity', 'unit_price', 'line_cost_amount', 'retail_price', 'handwritten_cost'],
        properties: {
          product_code: { type: 'string' },
          quantity: { type: 'number' },
          unit_price: NUM,
          line_cost_amount: NUM,
          retail_price: NUM,
          handwritten_cost: NUM,
        },
      },
    },
    total_quantity: NUM,
    total_cost_amount: NUM,
    total_retail_amount: NUM,
    handwritten_cost_total: NUM,
    note: { type: 'string' },
  },
};

async function readSlipImage(client, imageData, mimeType) {
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
    system: SYSTEM_PROMPT,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mimeType, data: imageData } },
        { type: 'text', text: 'この伝票を読み取ってください。' },
      ],
    }],
  });
  if (response.stop_reason === 'refusal') throw new Error('AIが読み取りを断りました');
  if (response.stop_reason === 'max_tokens') throw new Error('読み取り結果が途中で切れました');
  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
  return JSON.parse(text);
}

// 社名・店名から販売王の得意先コードと摘要（店舗名）を決める。摘要は過去の入力に合わせる。
const STORES = [
  { re: /MINI\s*mal|ミニマル/i, code: '3', memo: 'チクマミニマルコンセプト' },
  { re: /伊東/, code: '3', memo: 'チクマ伊東店' },
  { re: /下田|LAX/i, code: '3', memo: 'チクマ下田LAXstyle' },
  { re: /サントムーン|柿田川/, code: '3', memo: 'チクマサントムーン柿田川' },
  { re: /フラグメンツ|沼津/, code: '3', memo: 'チクフラグメンツららぽーと沼津' },
  { re: /VOICE|ボイス/i, code: '7', memo: null, memoSuffix: '様' },
  { re: /ブリューメ|ヒロノブ/, code: '9', memo: 'ブリューメラグリック様' },
  { re: /orion|オリオン|Nirvana|ニルヴァ/i, code: '15', memo: 'orion' },
  { re: /チク/, code: '3', memo: null },
];

function matchStore(storeName) {
  const name = (storeName || '').trim();
  const hit = STORES.find(s => s.re.test(name));
  if (!hit) return { customerCode: null, memo: name };
  if (hit.memo) return { customerCode: hit.code, memo: hit.memo };
  if (hit.code === '7') {
    const shop = name.replace(/VOICE|ボイス/i, '').trim();
    return { customerCode: '7', memo: `ボイス　${shop}${hit.memoSuffix}` };
  }
  return { customerCode: hit.code, memo: name, newStore: true };
}

const eq = (a, b) => a != null && b != null && Math.round(a) === Math.round(b);

// 読み取り結果を販売王の伝票データにし、合計・原価の食い違いを checks に集める。
// level: error = 直さないとCSVを作れない / warn = 確認してほしい
function toSlip(read) {
  const checks = [];
  const m = matchStore(read.store_name);
  // 画面で得意先を選び直した場合はそちらを使う
  const customerCode = read.customer_code || m.customerCode;
  const { memo } = m;
  const newStore = m.newStore && !read.customer_code;
  if (!customerCode) checks.push({ level: 'error', msg: `社名「${read.store_name}」の得意先がわかりません` });
  if (newStore) checks.push({ level: 'warn', msg: `店名「${read.store_name}」は過去の摘要にない店舗です。摘要を確認してください` });
  if (!read.delivery_date) checks.push({ level: 'error', msg: '納品日が読み取れません' });

  const lines = read.lines.map((l, i) => {
    const n = i + 1;
    const line = {
      productCode: l.product_code.replace(/\s+/g, ''),
      quantity: l.quantity,
      retailPrice: l.retail_price,
      unitPrice: l.unit_price,
      handwrittenCost: l.handwritten_cost,
      costPrice: null,
    };
    if (l.line_cost_amount != null && l.unit_price != null && !eq(l.quantity * l.unit_price, l.line_cost_amount)) {
      checks.push({ level: 'warn', line: n, msg: `${n}行目 ${line.productCode}: 数量${l.quantity}×原単価${l.unit_price}が原価金額${l.line_cost_amount}と合いません（読み間違いの可能性）` });
    }
    const r = customerCode
      ? hanbaiou.costRate({ customerCode, productCode: line.productCode, retailPrice: l.retail_price, unitPrice: l.unit_price })
      : { rate: null, reason: '得意先が不明' };
    line.salesRate = r.salesRate ?? null;
    line.supplier = r.supplier ?? hanbaiou.supplierOf(line.productCode);
    line.kind = r.kind ?? null;
    line.costRate = r.rate;
    line.ruleCost = r.rate == null ? null : Math.round((l.retail_price * r.rate) / 100);
    if (line.ruleCost == null) {
      checks.push({ level: 'error', line: n, msg: `${n}行目 ${line.productCode}: ${r.reason}。原価を入力してください` });
    } else if (l.handwritten_cost != null && !eq(l.handwritten_cost, line.ruleCost)) {
      const hwRate = Math.round((l.handwritten_cost / l.retail_price) * 1000) / 10;
      checks.push({
        level: 'error', line: n,
        msg: `${n}行目 ${line.productCode}: 手書き原価${l.handwritten_cost}円（${hwRate}%）と決まり（${line.supplier}・売値${line.salesRate}%→${line.kind}${r.rate}%＝${line.ruleCost}円）が違います。どちらにするか選んでください`,
      });
    } else {
      line.costPrice = line.ruleCost;
    }
    return line;
  });

  const sum = f => lines.reduce((s, l) => s + (f(l) || 0), 0);
  const qty = sum(l => l.quantity);
  if (read.total_quantity != null && !eq(qty, read.total_quantity)) checks.push({ level: 'warn', msg: `数量の合計${qty}が伝票の合計${read.total_quantity}と合いません` });
  const cost = sum(l => l.quantity * l.unitPrice);
  if (read.total_cost_amount != null && !eq(cost, read.total_cost_amount)) checks.push({ level: 'warn', msg: `原価金額の合計${cost}が伝票の合計${read.total_cost_amount}と合いません` });
  const retail = sum(l => l.quantity * l.retailPrice);
  if (read.total_retail_amount != null && !eq(retail, read.total_retail_amount)) checks.push({ level: 'warn', msg: `売価金額の合計${retail}が伝票の合計${read.total_retail_amount}と合いません` });
  const hw = sum(l => l.quantity * l.handwrittenCost);
  if (read.handwritten_cost_total != null && !eq(hw, read.handwritten_cost_total)) checks.push({ level: 'warn', msg: `手書き原価×数量の合計${hw}が手書きの合計${read.handwritten_cost_total}と合いません` });
  if (read.note) checks.push({ level: 'warn', msg: `読み取りメモ: ${read.note}` });

  return {
    slip: { slipNo: read.slip_no, date: read.delivery_date, customerCode, memo, storeName: read.store_name, lines },
    checks,
  };
}

module.exports = { readSlipImage, toSlip, matchStore, SCHEMA };
