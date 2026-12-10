// 販売王22「テキストデータ入力」用 売上伝票（消費税特例対応形式）CSV の生成と
// フレオの原価率ルール。
const iconv = require('iconv-lite');

// 得意先ごとの売値掛率（%）。プロパーとセールで原価率が変わる。
// 得意先コードは販売王の得意先台帳のもの。
const CUSTOMERS = {
  '3': { name: '有限会社チクマ', proper: 45, sale: 40 },
  '7': { name: '株式会社エリカ', proper: 50, sale: 45 },
  '9': { name: '有限会社ヒロノブ', proper: 50, sale: 45 },
  '15': { name: 'NirvanaDesignLabo', proper: 45, sale: 40 },
};

// 仕入先ごとのプロパー時の原価率（%）。セール時はどちらも 32%。
const SUPPLIER_PROPER_COST = { パボック: 35, リンクイット: 36 };
const SALE_COST = 32;

// 品番に英字が入っていればパボック、数字のみならリンクイット（チクマのみに販売）。
function supplierOf(productCode) {
  return /[A-Za-z]/.test(String(productCode)) ? 'パボック' : 'リンクイット';
}

// 明細1行の原価率を判定する。判定できない場合は rate: null と理由を返す。
function costRate({ customerCode, productCode, retailPrice, unitPrice }) {
  const cust = CUSTOMERS[String(customerCode)];
  if (!cust) return { rate: null, reason: `得意先コード ${customerCode} の掛率ルールが未登録` };
  if (!retailPrice || !unitPrice) return { rate: null, reason: '上代または単価がない' };

  const supplier = supplierOf(productCode);
  if (supplier === 'リンクイット' && String(customerCode) !== '3') {
    return { rate: null, supplier, reason: 'リンクイット商品はチクマ以外に販売しない想定' };
  }

  const salesRate = Math.round((unitPrice / retailPrice) * 1000) / 10;
  if (salesRate === cust.proper) return { rate: SUPPLIER_PROPER_COST[supplier], supplier, salesRate, kind: 'プロパー' };
  if (salesRate === cust.sale) return { rate: SALE_COST, supplier, salesRate, kind: 'セール' };
  return {
    rate: null,
    supplier,
    salesRate,
    reason: `売値掛率 ${salesRate}% が ${cust.name} のプロパー${cust.proper}%／セール${cust.sale}% のどちらでもない`,
  };
}

// 売上伝票（消費税特例対応形式）の56列。テキストデータ出力の1行目と同じ並び。
const HEADER = [
  '売上伝票番号', '売上伝票日付', '売上伝票区分', '統一伝票区分', '統一伝票分類コード',
  '直送指定', '委託区分', '赤伝票指定', '赤伝対応伝票番号', '見積番号',
  '得意先コード', '得意先名', '税率区分コード（明細）', '発送先コード', '発送先名',
  '自社担当者コード', '請求得意先コード', '請求得意先名', '随時請求区分', '請求予定日',
  '請求書発行日', '請求書発行済み', '請求先送月数', '回収日締切', '発送予定日',
  '発送済', '納品書発行済み', '付箋１', '付箋２', '摘要',
  '広告企画区分', '税込税計算の特例対応', '売上明細番号', '売上明細区分', '倉庫コード',
  '発送済', '商品コード', '商品名', '規格・型番', 'カラー',
  'サイズ', '計算式コード', '計算値１', '計算値２', '計算値３',
  '販売入数', '箱数', '数量', '数量単位', '単価',
  '原単価', '課税区分', '簡易課税事業区分', '備考', '金額',
  '粗利益',
].map(h => `売上伝票.${h}`);

// slips: [{ slipNo, date: 'YYYY/MM/DD', customerCode, memo, lines: [{ productCode, quantity, retailPrice, unitPrice, costPrice? }] }]
// 請求予定日・回収日などは空欄にして、販売王が得意先の締め日から決めるのに任せる。
function buildRows(slips) {
  const rows = [];
  const warnings = [];
  for (const slip of slips) {
    const cust = CUSTOMERS[String(slip.customerCode)] || { name: slip.customerName || '' };
    slip.lines.forEach((line, i) => {
      const qty = Number(line.quantity);
      const retail = Number(line.retailPrice);
      const unit = Number(line.unitPrice);
      let cost = line.costPrice != null && line.costPrice !== '' ? Number(line.costPrice) : null;
      if (cost == null) {
        const r = costRate({ customerCode: slip.customerCode, productCode: line.productCode, retailPrice: retail, unitPrice: unit });
        if (r.rate == null) {
          warnings.push({ slipNo: slip.slipNo, line: i + 1, productCode: line.productCode, reason: r.reason });
        } else {
          cost = Math.round((retail * r.rate) / 100);
        }
      }
      const amount = qty * unit;
      const profit = cost == null ? '' : amount - qty * cost;
      rows.push([
        slip.slipNo, slip.date, 2, '  ', '',
        0, 0, 1, '', '',
        slip.customerCode, cust.name, 4, '', '',
        '', slip.customerCode, cust.name, 0, '',
        '', 0, 0, '', slip.date,
        0, 0, 0, 0, slip.memo || '',
        '', 10, i + 1, qty < 0 ? 2 : 1, '',
        0, line.productCode, '　', '', '',
        '', 0, 0, 0, 0,
        0, 0, qty, '', unit,
        cost == null ? '' : cost, 1, 9, retail, amount,
        profit,
      ]);
    });
  }
  return { rows, warnings };
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// 販売王が読めるよう Shift_JIS(CP932)・CRLF で返す。
function toCsvBuffer(rows) {
  const text = [HEADER, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  return iconv.encode(text, 'CP932');
}

module.exports = { CUSTOMERS, supplierOf, costRate, buildRows, toCsvBuffer, HEADER };
