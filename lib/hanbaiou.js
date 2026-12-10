// 販売王22「テキストデータ入力」用 売上伝票（消費税特例対応形式）CSV の生成と
// フレオの原価率ルール。
const iconv = require('iconv-lite');

// 得意先ごとの売値掛率（%）。プロパーとセールで原価率が変わる。
// 得意先コードは販売王の得意先台帳のもの。
// closeDay: 締め日（31=末日）、collectMonths/collectDay: 回収予定（締め月のNか月後のN日。0なら回収日なし）
const CUSTOMERS = {
  '3': { name: '有限会社チクマ', proper: 45, sale: 40, closeDay: 20, collectMonths: 2, collectDay: 5 },
  '7': { name: '株式会社エリカ', proper: 50, sale: 45, closeDay: 31, collectMonths: 1, collectDay: 31 },
  '9': { name: '有限会社ヒロノブ', proper: 50, sale: 45, closeDay: 20, collectMonths: 1, collectDay: 16 },
  '15': { name: 'NirvanaDesignLabo', proper: 45, sale: 40, closeDay: 31, collectMonths: 0, collectDay: 0 },
};

const pad = n => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(y, m, 0).getDate(); // m は 1〜12
function ymd(y, m, d) {
  y += Math.floor((m - 1) / 12); m = ((m - 1) % 12) + 1;
  return `${y}/${pad(m)}/${pad(Math.min(d, lastDay(y, m)))}`;
}

// 伝票日付から請求予定日（締め日）と回収日締切を決める。販売王の得意先台帳の設定どおり。
function billingDates(customerCode, date) {
  const c = CUSTOMERS[String(customerCode)];
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(date || '');
  if (!c || !m) return { billDate: '', collectDate: '' };
  let [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const closeThisMonth = Math.min(c.closeDay, lastDay(y, mo));
  if (d > closeThisMonth) mo += 1;
  const billDate = ymd(y, mo, c.closeDay);
  const collectDate = c.collectMonths || c.collectDay ? ymd(y, mo + c.collectMonths, c.collectDay) : '';
  return { billDate, collectDate };
}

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
// 請求予定日・回収日締切は得意先の締め日から計算する（空欄だと販売王が取り込みを拒否する）。
function buildRows(slips) {
  const rows = [];
  const warnings = [];
  for (const slip of slips) {
    const cust = CUSTOMERS[String(slip.customerCode)] || { name: slip.customerName || '' };
    const { billDate, collectDate } = billingDates(slip.customerCode, slip.date);
    if (!billDate) warnings.push({ slipNo: slip.slipNo, line: 0, productCode: '', reason: '請求予定日を決められません（得意先か伝票日付を確認）' });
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
        '', slip.customerCode, cust.name, 0, billDate,
        '', 0, 0, collectDate, slip.date,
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
function toCsvBuffer(rows, header = HEADER) {
  const text = [header, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  return iconv.encode(text, 'CP932');
}

// 商品台帳（消費税特例対応形式）の65列。既存商品と同じく商品名は空欄、上代と仕入値だけ入れる。
const PRODUCT_HEADER = [
  '商品コード', '商品名', '商品名フリガナ', '商品名略称', '商品種別', '拡張商品コード', 'イニシャルキーカナ（商品）', 'イニシャルキー英字（商品）', '商品区分１', '商品区分２',
  '商品区分３', '付箋１', '付箋２', '規格・型番使用区分', '規格・型番', 'カラー使用区分', 'カラー', 'サイズ使用区分', 'サイズ', '数量単位',
  '販売入数', '仕入入数', '計算式コード', 'ワレモノ印刷', 'ナマモノ印刷', '主要仕入先コード１', '主要倉庫コード１', '発注ロット', 'リードタイム', '標準小売単価（上代）',
  '標準売値', '売値１', '売値２', '売値３', '税込標準小売単価（上代）', '税込標準売値', '税込売値１', '税込売値２', '税込売値３', '原単価',
  '最低販売警告見積', '最低販売警告受注', '最低販売警告売上', '最低販売価格', '標準仕入価格', '仕入値１', '仕入値２', '仕入値３', '仕入伝票最新単価区分', '販売時課税区分',
  '仕入時課税区分', '簡易課税商品区分', '在庫管理有無', '在庫管理開始日', '在庫評価法', '平均原価', '最終仕入値', '在庫繰越基準日', '基準日原単価', '在庫繰越数',
  '上限在庫数', '適正在庫数', '最低販売周期', '周期当たり販売数', '受託商品区分',
].map(h => `商品台帳.${h}`);

// 伝票に出てくる全品番の商品台帳行。販売王では「重複データは取り込まない」で取り込み、
// 登録済みの品番は飛ばして新しい品番だけ追加する。同じ品番が複数あれば最初の行を使う。
function buildProductRows(slips) {
  const seen = new Map();
  for (const slip of slips) {
    for (const l of slip.lines) {
      if (seen.has(l.productCode)) continue;
      const retail = Number(l.retailPrice);
      let cost = l.costPrice != null && l.costPrice !== '' ? Number(l.costPrice) : null;
      if (cost == null) {
        const r = costRate({ customerCode: slip.customerCode, productCode: l.productCode, retailPrice: retail, unitPrice: Number(l.unitPrice) });
        cost = r.rate == null ? 0 : Math.round((retail * r.rate) / 100);
      }
      seen.set(l.productCode, [
        l.productCode, '　', '', '　', 1, '', '     ', '     ', '', '',
        '', 0, 0, 1, '', 1, '', 1, '', '',
        0, 0, 0, 0, 0, '', '', 0, 0, retail,
        retail, retail, retail, retail, 0, 0, 0, 0, 0, cost,
        0, 0, 0, 0, cost, cost, cost, cost, 0, 1,
        1, 0, 0, '', 0, 0, 0, '', 0, 0,
        0, 0, 0, 0, 0,
      ]);
    }
  }
  return [...seen.values()];
}

module.exports = { CUSTOMERS, supplierOf, costRate, billingDates, buildRows, buildProductRows, toCsvBuffer, HEADER, PRODUCT_HEADER };
